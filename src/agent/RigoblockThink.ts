import { createOpenAI } from "@ai-sdk/openai";
import { generateText, jsonSchema, tool, type LanguageModel, type ToolSet, type UIMessage } from "ai";
import { Think, type PrepareStepContext, type Session, type StepConfig, type TurnConfig, type TurnContext } from "@cloudflare/think";
import { createCompactFunction } from "agents/sessions";
import { createAI, type CloudflareLanguageModelId } from "agents/models/ai-sdk";
import { callable } from "agents";
import {
  defaultConversationName,
  type MessengerConversationTarget,
  type MessengerEvent,
  type ThinkMessengers,
} from "@cloudflare/think/messengers";
import telegramMessenger from "@cloudflare/think/messengers/telegram";
import { SETTLEMENT_OVERRIDES_HEADER } from "@x402/core/server";
import type { Address } from "viem";
import type {
  ChatResponse,
  Env,
  RequestContext,
  ToolCallResult,
  UnsignedTransaction,
} from "../types.js";
import { AGENT_TOOL_DEFINITIONS, RUNTIME_CONTEXT_PACK, getToolX402Price } from "../llm/tools.js";
import { SYSTEM_PROMPT } from "../llm/prompts.js";
import { getSkillTools } from "../skills/index.js";
import { invokeToolCall, toolErrorResult, VAULT_TX_TOOLS, type ToolResult } from "../llm/client.js";
import { prepareTransaction } from "../services/transactionPrepare.js";
import {
  settleInternalX402Payment,
  verifyInternalX402Payment,
  type VerifiedInternalPayment,
} from "../middleware/x402.js";
import {
  BillingError,
  getBillingBalance,
  getRouteRequirements,
  priceToAmount,
  signBillingPayment,
} from "../services/billing.js";
import { getTelegramUser } from "../services/telegramPairing.js";
import { sendMessage } from "../services/telegram.js";
import { estimateInferenceCost } from "../services/inferenceCost.js";
import {
  releaseInferenceBudget,
  reserveInferenceBudget,
  settleInferenceBudget,
  DEFAULT_INFERENCE_DAILY_LIMIT_USD,
} from "../services/inferenceBudget.js";
import { recordConversationTitle, recordConversationTurn } from "../routes/conversations.js";
import { isVaultOwner } from "../services/vault.js";
import { finalizeChatResponse } from "../services/chatExecution.js";

const DEFAULT_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const ZERO_VAULT = "0x0000000000000000000000000000000000000000";

interface TurnConfiguration {
  context: RequestContext;
  aiApiKey?: string;
  aiModel?: string;
  aiBaseUrl?: string;
  internalPayment?: boolean;
  externalPayment?: boolean;
  confirmExecution?: boolean;
}

interface TurnToolContext {
  configuration: TurnConfiguration;
  artifacts: TurnArtifacts;
}

interface TurnArtifacts {
  transactions: UnsignedTransaction[];
  toolCalls: ToolCallResult[];
  toolFingerprints: Set<string>;
  toolResults: Map<string, unknown>;
  chainSwitch?: number;
  suggestions?: string[];
  metadata?: Record<string, unknown>;
  dexProvider?: string;
  modelsUsed: Set<string>;
}

interface TurnMetadata extends Omit<TurnArtifacts, "modelsUsed" | "toolFingerprints" | "toolResults"> {
  requestId: string;
  context: RequestContext;
  internalPayment: boolean;
  externalPayment: boolean;
  userProvider: boolean;
  confirmExecution?: boolean;
  finalModel: string;
  modelsUsed: string[];
  usage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
}

function textFromModelContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } =>
      typeof part === "object" && part !== null && (part as { type?: string }).type === "text",
    )
    .map((part) => part.text)
    .join("");
}

function isOperationRequest(messages: PrepareStepContext["messages"]): boolean {
  const latest = [...messages].reverse().find((message) => message.role === "user")?.content;
  const text = textFromModelContent(latest).trim();
  return /\b(swap|sell|buy|exchange|convert|trade|bridge|transfer|stake|unstake|deploy|fund|mint|close|increase|decrease|reduce|open|quote|wrap|unwrap|deposit|withdraw|cancel|claim|collect|long|short|check|get|list|show|view|refresh|update|sync|verify|retry|balance|positions?)\b/i.test(text)
    || /^(?:yes|y|ok|okay|retry|go ahead|do it)[.!\s]*$/i.test(text);
}

function textFromParts(parts: Array<{ type: string }>): string {
  return parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function turnMetadata(message: UIMessage): TurnMetadata | null {
  if (!message.metadata || typeof message.metadata !== "object") return null;
  const metadata = (message.metadata as Record<string, unknown>).rigoblock;
  return metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? metadata as TurnMetadata
    : null;
}

function normalizeUsage(usage: unknown): TurnMetadata["usage"] {
  if (!usage || typeof usage !== "object") return undefined;
  const value = usage as {
    inputTokens?: number | { total?: number; cacheRead?: number };
    outputTokens?: number | { total?: number };
    cachedInputTokens?: number;
    inputTokenDetails?: { cacheReadTokens?: number };
  };
  return {
    inputTokens: typeof value.inputTokens === "number" ? value.inputTokens : value.inputTokens?.total ?? 0,
    cachedInputTokens: value.cachedInputTokens
      ?? value.inputTokenDetails?.cacheReadTokens
      ?? (typeof value.inputTokens === "object" ? value.inputTokens.cacheRead ?? 0 : 0),
    outputTokens: typeof value.outputTokens === "number" ? value.outputTokens : value.outputTokens?.total ?? 0,
  };
}

export class RigoblockThink extends Think<Env, { operatorAddress?: string }> {
  initialState = {};
  private cloudflareAI?: ReturnType<typeof createAI>;
  private responsePromises = new Map<string, Promise<ChatResponse>>();
  private turnToolContexts = new Map<string, TurnToolContext>();

  override resolveModel(model = this.getModel()): LanguageModel {
    if (typeof model !== "string") return model;
    this.cloudflareAI ??= createAI({ binding: this.getAIBinding() });
    return this.cloudflareAI(
      model as CloudflareLanguageModelId,
      model.startsWith("@cf/") ? { reasoningEffort: null, sessionAffinity: this.sessionAffinity } : undefined,
    );
  }

  async setOperator(operatorAddress: string): Promise<void> {
    if (this.state.operatorAddress !== operatorAddress) this.setState({ operatorAddress });
  }

  @callable()
  async resetTelegramThread(telegramUserId: number): Promise<void> {
    await this.deleteSubAgent(RigoblockThink, `messenger:telegram:telegram:${telegramUserId}`);
  }

  getModel(): LanguageModel | string {
    return DEFAULT_MODEL;
  }

  getSystemPrompt(): string {
    return SYSTEM_PROMPT;
  }

  getMessengers(): ThinkMessengers {
    if (!this.env.TELEGRAM_BOT_TOKEN || !this.env.TELEGRAM_BOT_USERNAME || !this.env.TELEGRAM_WEBHOOK_SECRET) {
      return {};
    }
    return {
      telegram: telegramMessenger({
        token: this.env.TELEGRAM_BOT_TOKEN,
        userName: this.env.TELEGRAM_BOT_USERNAME,
        secretToken: this.env.TELEGRAM_WEBHOOK_SECRET,
        conversation: (event) => this.configureTelegramConversation(event),
      }),
    };
  }

  private submittedConfiguration(): TurnConfiguration | undefined {
    const configuration = this.activeTurnMetadata?.rigoblock;
    return configuration && typeof configuration === "object" && !Array.isArray(configuration)
      ? configuration as TurnConfiguration
      : undefined;
  }

  private modelForTurn(configuration: TurnConfiguration, modelsUsed?: Set<string>): LanguageModel {
    const { aiApiKey, aiModel, aiBaseUrl } = configuration;
    const model = aiModel || DEFAULT_MODEL;
    modelsUsed?.add(model);
    if (aiApiKey) {
      return createOpenAI({ apiKey: aiApiKey, ...(aiBaseUrl ? { baseURL: aiBaseUrl } : {}) })(model);
    }
    return this.resolveModel(model);
  }

  configureSession(session: Session): Session {
    return session.onCompaction(createCompactFunction({
      summarize: async (prompt) => {
        const configuration = this.submittedConfiguration() || {
          context: {
            vaultAddress: ZERO_VAULT as Address,
            chainId: 1,
            isBrowserRequest: false,
            executionMode: "manual",
          },
        };
        const { text } = await generateText({ model: this.modelForTurn(configuration), prompt });
        return text;
      },
      keepRecentTokens: 20_000,
    })).compactAfter(80_000);
  }

  private async configureTelegramConversation(event: MessengerEvent): Promise<MessengerConversationTarget> {
    const author = event.message?.author ?? event.action?.user;
    if (!author?.userId) throw new Error("Telegram user information is unavailable");
    const telegramUser = await getTelegramUser(this.env.KV, Number(author.userId));
    const vault = telegramUser?.vaults[telegramUser.activeVaultIndex];
    if (!telegramUser || !vault) {
      throw new Error("Pair a vault from the Rigoblock web app before using Telegram.");
    }
    const name = defaultConversationName(event);
    const agent = await this.subAgent(RigoblockThink, name);
    await agent.setTelegramConfiguration({
      context: {
        vaultAddress: vault.address,
        chainId: vault.chainId,
        operatorAddress: vault.operatorAddress || telegramUser.operatorAddress,
        operatorVerified: true,
        isBrowserRequest: false,
        executionMode: "delegated",
      },
      internalPayment: true,
    });
    return { target: "subagent", name };
  }

  @callable()
  async setTelegramConfiguration(configuration: TurnConfiguration): Promise<void> {
    await this.ctx.storage.kv.put("telegram:configuration", configuration);
  }

  private async resolveConfiguration(ctx: TurnContext): Promise<TurnConfiguration> {
    const telegramConfiguration = await this.ctx.storage.kv.get<TurnConfiguration>("telegram:configuration");
    if (telegramConfiguration) return telegramConfiguration;

    const submitted = this.submittedConfiguration();
    if (submitted) return submitted;

    const configuration = ctx.body as unknown as TurnConfiguration;
    const operatorAddress = this.state.operatorAddress;
    if (!operatorAddress) throw new Error("Authentication required");
    return {
      ...configuration,
      context: {
        ...configuration.context,
        operatorAddress: operatorAddress as Address,
        operatorVerified: true,
        isBrowserRequest: true,
      },
      internalPayment: !configuration.aiApiKey,
      externalPayment: false,
    };
  }

  private async preflightBilling(configuration: TurnConfiguration, requestId: string): Promise<void> {
    const { context } = configuration;
    const operatorAddress = context.operatorAddress;
    if (configuration.internalPayment && operatorAddress) {
      const [requirements, balance] = await Promise.all([
        getRouteRequirements(this.env, "POST", "/api/chat"),
        getBillingBalance(this.env, operatorAddress),
      ]);
      if (balance < requirements.amount) {
        throw new BillingError(
          "insufficient_deposit",
          `Deposit balance (${balance}) is below the required amount (${requirements.amount} micro-USDC)`,
        );
      }
    }
    if (configuration.aiApiKey || !context.operatorVerified || !operatorAddress) return;
    const limit = await this.env.KV.get<number>(`inference-daily-limit:${operatorAddress.toLowerCase()}`, "json")
      ?? DEFAULT_INFERENCE_DAILY_LIMIT_USD;
    const result = await reserveInferenceBudget(
      this.env,
      operatorAddress,
      BigInt(Math.round(limit * 1_000_000)),
    );
    if (!result.allowed) throw new Error("Your rolling 24-hour inference spending limit has been reached.");
    await this.ctx.storage.kv.put(`budget:${requestId}`, operatorAddress);
  }

  async beforeTurn(ctx: TurnContext): Promise<TurnConfig> {
    const configuration = await this.resolveConfiguration(ctx);
    const requestId = ctx.requestId || crypto.randomUUID();
    const firstUserContent = ctx.messages.find((message) => message.role === "user")?.content;
    const artifacts: TurnArtifacts = {
      transactions: [],
      toolCalls: [],
      toolFingerprints: new Set<string>(),
      toolResults: new Map<string, unknown>(),
      modelsUsed: new Set<string>(),
    };
    await this.preflightBilling(configuration, requestId);
    const conversationId = this.name.startsWith("chat:") ? this.name.slice(5) : undefined;
    await recordConversationTitle(
      this.env,
      configuration.context.operatorAddress,
      conversationId,
      textFromModelContent(firstUserContent),
    );

    const { context } = configuration;
    const contextDocs = (context.contextDocs || [])
      .filter((doc) => typeof doc === "string" && doc.trim())
      .slice(0, 6)
      .map((doc, index) => `DOC ${index + 1}:\n${doc.slice(0, 3000)}`)
      .join("\n\n---\n");
    const vaultLine = context.vaultAddress.toLowerCase() === ZERO_VAULT
      ? "Vault address: none (pool deployment is allowed only on explicit request)"
      : `Vault address: ${context.vaultAddress}`;
    const system = `${this.getSystemPrompt()}

${RUNTIME_CONTEXT_PACK}

CURRENT SESSION CONTEXT:
- ${vaultLine}
- Chain ID: ${context.chainId}
- Operator wallet: ${context.operatorAddress || "not connected"}
- Execution mode: ${context.executionMode || "manual"}
${contextDocs ? `\nREQUEST-SCOPED CONTEXT DOCS:\n${contextDocs}` : ""}`;
    const tools = this.getTools();
    (this.turnToolContexts ??= new Map()).set(requestId, { configuration, artifacts });

    return {
      system,
      model: this.modelForTurn(configuration, artifacts.modelsUsed),
      tools,
      activeTools: Object.keys(tools),
      maxSteps: 8,
      messageMetadata: ({ part }) => {
        if (part.type !== "finish") return undefined;
        const { modelsUsed, toolFingerprints: _toolFingerprints, toolResults: _toolResults, ...turnArtifacts } = artifacts;
        return {
          rigoblock: {
            ...turnArtifacts,
            requestId,
            context: { ...context, aiApiKey: undefined },
            internalPayment: !!configuration.internalPayment,
            externalPayment: !!configuration.externalPayment,
            userProvider: !!configuration.aiApiKey,
            confirmExecution: configuration.confirmExecution,
            finalModel: configuration.aiModel || DEFAULT_MODEL,
            modelsUsed: [...modelsUsed],
            usage: normalizeUsage(part.totalUsage),
          } satisfies TurnMetadata,
        };
      },
    };
  }

  override beforeStep(ctx: PrepareStepContext): StepConfig {
    return { toolChoice: ctx.stepNumber === 0 && isOperationRequest(ctx.messages) ? "required" : "auto" };
  }

  override getTools(): ToolSet {
    const definitions = [...AGENT_TOOL_DEFINITIONS, ...getSkillTools()];
    return Object.fromEntries(definitions.map((definition) => {
      const name = definition.function.name;
      return [name, tool({
        description: definition.function.description,
        inputSchema: jsonSchema(definition.function.parameters as never),
        execute: async (args) => {
          const requestId = this.activeTurn?.requestId;
          const turn = requestId ? this.turnToolContexts?.get(requestId) : undefined;
          if (!turn) throw new Error("The active turn's tool configuration is unavailable");
          return this.executeRigoblockTool(turn.configuration, turn.artifacts, name, args as Record<string, unknown>);
        },
      })];
    }));
  }

  private async executeRigoblockTool(
    configuration: TurnConfiguration,
    artifacts: TurnArtifacts,
    name: string,
    args: Record<string, unknown>,
  ) {
    const fingerprint = `${name}:${JSON.stringify(args)}`;
    if (artifacts.toolFingerprints.has(fingerprint)) return artifacts.toolResults.get(fingerprint);
    artifacts.toolFingerprints.add(fingerprint);
    const { context } = configuration;
    const fail = (result: ToolResult) => {
      artifacts.toolCalls.push({
        name,
        arguments: args,
        result: result.message,
        error: true,
        metadata: { ...result.metadata, error: result.error },
      });
      artifacts.toolResults.set(fingerprint, result);
      return result;
    };
    try {
      if (context.isBrowserRequest && VAULT_TX_TOOLS.has(name)) {
        const owner = await isVaultOwner(context.chainId, context.vaultAddress, context.operatorAddress!);
        if (!owner) throw new Error("Access denied: operator is not the vault owner");
      }
      let toolPayment: VerifiedInternalPayment | undefined;
      if (configuration.aiApiKey && !configuration.externalPayment && context.operatorVerified && context.operatorAddress) {
        const { paymentSignature } = await signBillingPayment(
          this.env,
          context.operatorAddress,
          "POST",
          `/api/tools?toolName=${name}`,
        );
        toolPayment = await verifyInternalX402Payment(this.env, "POST", `/api/tools?toolName=${name}`, paymentSignature);
      }
      const result = await invokeToolCall(this.env, context, name, args);
      if (result.error) return fail(result);
      let message = result.message;
      if (result.transaction) {
        const { tx, warning } = await prepareTransaction(this.env, context, result.transaction);
        artifacts.transactions.push(tx);
        if (warning) message += `\n${warning}`;
      }
      if (result.chainSwitch) {
        artifacts.chainSwitch = result.chainSwitch;
        context.chainId = result.chainSwitch;
      }
      if (result.suggestions?.length) artifacts.suggestions = result.suggestions;
      if (result.metadata) artifacts.metadata = { ...artifacts.metadata, ...result.metadata };
      if (name === "get_swap_quote" || name === "build_vault_swap") {
        artifacts.dexProvider = String(args.dex || "0x").toLowerCase() === "uniswap" ? "Uniswap" : "0x";
      } else if (name.startsWith("gmx_")) {
        artifacts.dexProvider = "GMX";
      } else if (name.startsWith("hyperliquid_")) {
        artifacts.dexProvider = "Hyperliquid";
      } else if (name.startsWith("lighter_")) {
        artifacts.dexProvider = "Lighter";
      }
      if (toolPayment) {
        await settleInternalX402Payment(this.env, toolPayment, {
          [SETTLEMENT_OVERRIDES_HEADER]: JSON.stringify({ amount: getToolX402Price(name) }),
        });
      }
      artifacts.toolCalls.push({
        name,
        arguments: args,
        result: message,
        error: false,
        metadata: result.metadata,
      });
      const output = {
        message,
        chainSwitch: result.chainSwitch,
        suggestions: result.suggestions,
        metadata: result.metadata,
      };
      if (name.startsWith("set_") || name.startsWith("enable_") || name.startsWith("reset_") || name === "disable_nav_shield") {
        await this.deliverNotice(result.message, { informModel: true });
      }
      artifacts.toolResults.set(fingerprint, output);
      return output;
    } catch (error) {
      return fail(toolErrorResult(error));
    }
  }

  private responseKey(requestId: string): string {
    return `response:${requestId}`;
  }

  private async finalizedResponseForTurn(message: UIMessage): Promise<ChatResponse> {
    const metadata = turnMetadata(message);
    if (!metadata) throw new Error("Think completed without Rigoblock message metadata");
    const stored = await this.ctx.storage.kv.get<ChatResponse>(this.responseKey(metadata.requestId));
    if (stored) return stored;
    const pending = this.responsePromises?.get(metadata.requestId);
    if (pending) return pending;
    const responsePromise = this.responseForTurn(message)
      .then(async (response) => {
        await this.ctx.storage.kv.put(this.responseKey(metadata.requestId), response);
        return response;
      })
      .finally(() => this.responsePromises?.delete(metadata.requestId));
    (this.responsePromises ??= new Map()).set(metadata.requestId, responsePromise);
    return responsePromise;
  }

  async onChatResponse(result: Parameters<Think["onChatResponse"]>[0]): Promise<void> {
    this.turnToolContexts?.delete(result.requestId);
    const metadata = turnMetadata(result.message);
    const conversationId = this.name.startsWith("chat:") ? this.name.slice(5) : undefined;
    await recordConversationTurn(
      this.env,
      metadata?.context.operatorAddress,
      conversationId,
      textFromParts(result.message.parts),
    );
    if (!metadata || result.status !== "completed") return;

    const finalized = await this.finalizedResponseForTurn(result.message);
    if (finalized.operationId) {
      const chatId = this.name.match(/^messenger:telegram:telegram:(-?\d+)$/)?.[1];
      if (chatId) {
        await sendMessage(
          this.env.TELEGRAM_BOT_TOKEN!,
          Number(chatId),
          "🔔 <b>Transaction ready.</b>\nTap ✅ Execute to confirm or ❌ Cancel.",
          { inline_keyboard: [[
            { text: "✅ Execute", callback_data: `exec:${finalized.operationId}` },
            { text: "❌ Cancel", callback_data: `cancel:${finalized.operationId}` },
          ]] },
        ).catch((error) => console.warn("[think] Telegram confirmation delivery failed", error));
      }
    }

    const settlementKey = `settlement:${result.requestId}`;
    if (await this.ctx.storage.kv.get(settlementKey)) return;
    await this.ctx.storage.kv.put(settlementKey, "settling");
    const budgetOperator = await this.ctx.storage.kv.get<string>(`budget:${result.requestId}`);
    let amount: string;
    try {
      amount = estimateInferenceCost({
        reply: textFromParts(result.message.parts),
        toolCalls: metadata.toolCalls,
        modelsUsed: metadata.modelsUsed,
        finalModel: metadata.finalModel,
        usage: metadata.usage,
      }, !metadata.userProvider);
    } catch (error) {
      if (budgetOperator) await releaseInferenceBudget(this.env, budgetOperator).catch(() => {});
      await this.ctx.storage.kv.delete(`budget:${result.requestId}`);
      await this.ctx.storage.kv.delete(settlementKey);
      throw error;
    }
    if (budgetOperator) {
      await settleInferenceBudget(this.env, budgetOperator, priceToAmount(amount));
      await this.ctx.storage.kv.delete(`budget:${result.requestId}`);
    }
    if (metadata.internalPayment && metadata.context.operatorAddress) {
      const { paymentSignature } = await signBillingPayment(
        this.env,
        metadata.context.operatorAddress,
        "POST",
        "/api/chat",
      );
      const payment = await verifyInternalX402Payment(this.env, "POST", "/api/chat", paymentSignature);
      await settleInternalX402Payment(this.env, payment, {
        [SETTLEMENT_OVERRIDES_HEADER]: JSON.stringify({ amount }),
      });
    }
    await this.ctx.storage.kv.put(settlementKey, "settled");
  }

  onChatError(error: unknown, ctx?: { requestId?: string }): unknown {
    if (ctx?.requestId) this.turnToolContexts?.delete(ctx.requestId);
    console.error(`[think] Chat turn failed: ${error instanceof Error ? error.message : String(error)}`, error);
    if (ctx?.requestId) {
      this.ctx.waitUntil((async () => {
        const key = `budget:${ctx.requestId}`;
        const operatorAddress = await this.ctx.storage.kv.get<string>(key);
        if (!operatorAddress) return;
        await releaseInferenceBudget(this.env, operatorAddress).catch(() => {});
        await this.ctx.storage.kv.delete(key);
      })());
    }
    return error;
  }

  private async responseForTurn(message: UIMessage): Promise<ChatResponse> {
    const metadata = turnMetadata(message);
    if (!metadata) throw new Error("Think completed without Rigoblock message metadata");
    const response: ChatResponse = {
      reply: textFromParts(message.parts),
      toolCalls: metadata.toolCalls,
      transaction: metadata.transactions.at(-1),
      transactions: metadata.transactions.length ? metadata.transactions : undefined,
      chainSwitch: metadata.chainSwitch,
      suggestions: metadata.suggestions,
      metadata: metadata.metadata,
      dexProvider: metadata.dexProvider,
      usage: metadata.usage,
      modelsUsed: metadata.modelsUsed,
      finalModel: metadata.finalModel,
    };
    return finalizeChatResponse(
      this.env,
      response,
      metadata.context,
      metadata.confirmExecution,
    );
  }

  async runConfiguredTurn(messages: UIMessage[], configuration: TurnConfiguration): Promise<ChatResponse> {
    const submission = await this.submitMessages(messages, {
      metadata: { rigoblock: configuration },
    });
    const result = await this.waitForSubmission(submission.submissionId, { timeoutMs: 300_000 });
    if (!result) throw new Error("Think submission disappeared before completion");
    if (result.status !== "completed" || !result.messageId) {
      throw new Error(result.error || `Think turn did not complete (${result.status})`);
    }
    const message = (await this.getMessages()).find((item) => item.id === result.messageId);
    if (!message) throw new Error("Think completed without its assistant message");
    return this.responseForTurn(message as UIMessage);
  }

  @callable()
  async getBrowserResponse(requestId: string): Promise<ChatResponse> {
    const message = (await this.getMessages()).find((item) => turnMetadata(item as UIMessage)?.requestId === requestId);
    if (!message) throw new Error("Think completed without its assistant message");
    return this.finalizedResponseForTurn(message as UIMessage);
  }

  @callable()
  async getBrowserResponses(): Promise<Record<string, ChatResponse>> {
    const responses: Record<string, ChatResponse> = {};
    for (const message of await this.getMessages()) {
      const requestId = turnMetadata(message as UIMessage)?.requestId;
      if (!requestId) continue;
      const response = await this.ctx.storage.kv.get<ChatResponse>(this.responseKey(requestId));
      if (response) responses[requestId] = response;
    }
    return responses;
  }

  @callable()
  async recordBrowserExecution(
    requestId: string,
    execution: Pick<ChatResponse, "executionResult" | "executionResults" | "fallbackToManual" | "cancelled">,
  ): Promise<ChatResponse> {
    const key = this.responseKey(requestId);
    const stored = await this.ctx.storage.kv.get<ChatResponse>(key);
    if (!stored) throw new Error("The prepared turn response is unavailable");
    const response = {
      ...stored,
      executionResult: execution.executionResult,
      executionResults: execution.executionResults,
      fallbackToManual: execution.fallbackToManual,
      cancelled: execution.cancelled,
    };
    await this.ctx.storage.kv.put(key, response);
    return response;
  }
}
