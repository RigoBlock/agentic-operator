import { createOpenAI } from "@ai-sdk/openai";
import { generateText, jsonSchema, tool, type LanguageModel, type ToolSet } from "ai";
import { Think, type Session, type StepContext, type TurnConfig, type TurnContext } from "@cloudflare/think";
import { createCompactFunction } from "agents/sessions";
import { callable } from "agents";
import type { ThinkMessengers } from "@cloudflare/think/messengers";
import telegramMessenger from "@cloudflare/think/messengers/telegram";
import { SETTLEMENT_OVERRIDES_HEADER } from "@x402/core/server";
import type { Address } from "viem";
import type {
  ChatMessage,
  ChatResponse,
  Env,
  RequestContext,
  ToolCallResult,
  UnsignedTransaction,
} from "../types.js";
import { AGENT_TOOL_DEFINITIONS, RUNTIME_CONTEXT_PACK, getToolX402Price } from "../llm/tools.js";
import {
  buildSystemPrompt,
  detectDomains,
} from "../llm/prompts.js";
import { getSkillSystemPrompt, getSkillTools } from "../skills/index.js";
import { executeToolCall, guardUnbackedExecutionReply, VAULT_TX_TOOLS } from "../llm/client.js";
import { sanitizeError } from "../config.js";
import { decodeRevertData, getRevertDataFromError } from "../services/errorDecoder.js";
import { prepareTransaction } from "../services/transactionPrepare.js";
import { prepareTelegramPayment, settleTelegramPayment } from "../services/telegramBilling.js";
import { priceToAmount } from "../services/billing.js";
import { getTelegramUser } from "../services/telegramPairing.js";
import type { VerifiedInternalPayment } from "../middleware/x402.js";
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

const DEFAULT_MODEL = "moonshotai/kimi-k3.1-pro-highspeed";
const ZERO_VAULT = "0x0000000000000000000000000000000000000000";

interface TurnConfiguration {
  context: RequestContext;
  aiApiKey?: string;
  aiModel?: string;
  aiBaseUrl?: string;
  internalPayment?: boolean;
  confirmExecution?: boolean;
}

export interface ThinkTurnArtifacts {
  transactions: UnsignedTransaction[];
  toolCalls: ToolCallResult[];
  chainSwitch?: number;
  suggestions?: string[];
  metadata?: Record<string, unknown>;
  dexProvider?: string;
  usage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
  modelsUsed: string[];
  finalModel: string;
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

function toChatMessages(messages: TurnContext["messages"]): ChatMessage[] {
  return messages.map((message) => ({
    role: message.role as ChatMessage["role"],
    content: textFromModelContent(message.content),
  }));
}

export class RigoblockThink extends Think<Env> {
  private configuration: TurnConfiguration = {
    context: {
      vaultAddress: ZERO_VAULT as Address,
      chainId: 1,
      isBrowserRequest: false,
      executionMode: "manual",
    },
  };

  private transactions: UnsignedTransaction[] = [];
  private toolResults: ToolCallResult[] = [];
  private chainSwitch?: number;
  private suggestions?: string[];
  private metadata?: Record<string, unknown>;
  private dexProvider?: string;
  private usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  private usageReported = false;
  private modelsUsed = new Set<string>();
  private internalPayment?: VerifiedInternalPayment;
  private budgetReserved = false;
  private inputMessages: ChatMessage[] = [];
  private browserOperator?: string;

  override async onStart(props?: { operatorAddress?: string }): Promise<void> {
    await super.onStart(props);
    this.browserOperator = props?.operatorAddress;
  }

  async configureTurn(configuration: TurnConfiguration): Promise<void> {
    this.configuration = { ...configuration, internalPayment: false };
  }

  private configureWebTurn(configuration: TurnConfiguration): void {
    if (!this.browserOperator) throw new Error("Authentication required");
    this.configuration = {
      ...configuration,
      context: {
        ...configuration.context,
        operatorAddress: this.browserOperator as Address,
        operatorVerified: true,
        isBrowserRequest: true,
      },
      internalPayment: !configuration.aiApiKey,
    };
  }

  getModel(): LanguageModel | string {
    return DEFAULT_MODEL;
  }

  getSystemPrompt(): string {
    return `${buildSystemPrompt(new Set(["swap", "vault"]), getSkillSystemPrompt() || undefined)}\n\n${RUNTIME_CONTEXT_PACK}`;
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
      }),
    };
  }

  private modelForTurn(): LanguageModel {
    const { aiApiKey, aiModel, aiBaseUrl } = this.configuration;
    const model = aiModel || DEFAULT_MODEL;
    this.modelsUsed.add(model);
    if (aiApiKey) {
      return createOpenAI({ apiKey: aiApiKey, ...(aiBaseUrl ? { baseURL: aiBaseUrl } : {}) })(model);
    }
    return this.resolveModel(model);
  }

  configureSession(session: Session): Session {
    return session.onCompaction(createCompactFunction({
      summarize: async (prompt) => {
        const { text, usage } = await generateText({ model: this.modelForTurn(), prompt });
        this.recordUsage(usage);
        return text;
      },
      keepRecentTokens: 20_000,
    })).compactAfter(80_000);
  }

  private async prepareInternalPayment(): Promise<void> {
    const operatorAddress = this.configuration.context.operatorAddress;
    if (!operatorAddress) throw new Error("Authentication required");
    this.internalPayment = await prepareTelegramPayment(this.env, operatorAddress, "POST", "/api/chat");
    const limit = await this.env.KV.get<number>(`inference-daily-limit:${operatorAddress.toLowerCase()}`, "json")
      ?? DEFAULT_INFERENCE_DAILY_LIMIT_USD;
    const result = await reserveInferenceBudget(
      this.env,
      operatorAddress,
      BigInt(Math.round(limit * 1_000_000)),
    );
    if (!result.allowed) throw new Error("Your rolling 24-hour inference spending limit has been reached.");
    this.budgetReserved = true;
  }

  async beforeTurn(ctx: TurnContext): Promise<TurnConfig> {
    this.transactions = [];
    this.toolResults = [];
    this.chainSwitch = undefined;
    this.suggestions = undefined;
    this.metadata = undefined;
    this.dexProvider = undefined;
    this.usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    this.usageReported = false;
    this.modelsUsed.clear();

    const messages = toChatMessages(ctx.messages);
    this.inputMessages = messages;
    await recordConversationTitle(
      this.env,
      this.configuration.context.operatorAddress,
      this.name.startsWith("chat:") ? this.name.slice(5) : undefined,
      this.inputMessages.find((message) => message.role === "user")?.content || "",
    );
    const messenger = this.getMessengerContext();
    if (messenger?.author?.userId) {
      const telegramUser = await getTelegramUser(this.env.KV, Number(messenger.author.userId));
      const vault = telegramUser?.vaults[telegramUser.activeVaultIndex];
      if (!telegramUser || !vault) {
        throw new Error("Pair a vault from the Rigoblock web app before using Telegram.");
      }
      const operatorAddress = vault.operatorAddress || telegramUser.operatorAddress;
      this.configuration.context = {
        vaultAddress: vault.address,
        chainId: vault.chainId,
        operatorAddress,
        operatorVerified: true,
        isBrowserRequest: false,
        executionMode: "delegated",
      };
      this.configuration.internalPayment = true;
    } else {
      this.configureWebTurn(ctx.body as unknown as TurnConfiguration);
    }
    if (!ctx.continuation && this.configuration.internalPayment && !this.internalPayment) {
      await this.prepareInternalPayment();
    }
    const domains = detectDomains(messages);
    const { context } = this.configuration;
    const contextDocs = (context.contextDocs || [])
      .filter((doc) => typeof doc === "string" && doc.trim())
      .slice(0, 6)
      .map((doc, index) => `DOC ${index + 1}:\n${doc.slice(0, 3000)}`)
      .join("\n\n---\n");
    const vaultLine = context.vaultAddress.toLowerCase() === ZERO_VAULT
      ? "Vault address: none (pool deployment is allowed only on explicit request)"
      : `Vault address: ${context.vaultAddress}`;
    const system = `${buildSystemPrompt(domains, getSkillSystemPrompt() || undefined)}

${RUNTIME_CONTEXT_PACK}

CURRENT SESSION CONTEXT:
- ${vaultLine}
- Chain ID: ${context.chainId}
- Operator wallet: ${context.operatorAddress || "not connected"}
- Execution mode: ${context.executionMode || "manual"}
${contextDocs ? `\nREQUEST-SCOPED CONTEXT DOCS:\n${contextDocs}` : ""}`;

    return {
      system,
      model: this.modelForTurn(),
      activeTools: Object.keys(this.getTools()),
      maxSteps: 8,
    };
  }

  getTools(): ToolSet {
    const definitions = [...AGENT_TOOL_DEFINITIONS, ...getSkillTools()];
    return Object.fromEntries(definitions.map((definition) => {
      const name = definition.function.name;
      return [name, tool({
        description: definition.function.description,
        inputSchema: jsonSchema(definition.function.parameters as never),
        execute: async (args) => this.executeRigoblockTool(name, args as Record<string, unknown>),
      })];
    }));
  }

  private async executeRigoblockTool(name: string, args: Record<string, unknown>) {
    const { context } = this.configuration;
    try {
      if (context.isBrowserRequest && VAULT_TX_TOOLS.has(name)) {
        const owner = await isVaultOwner(context.chainId, context.vaultAddress, context.operatorAddress!);
        if (!owner) throw new Error("Access denied: operator is not the vault owner");
      }
      const toolPayment = this.configuration.aiApiKey && context.operatorAddress
        ? await prepareTelegramPayment(this.env, context.operatorAddress, "POST", `/api/tools?toolName=${name}`)
        : undefined;
      const result = await executeToolCall(this.env, context, name, args);
      let message = result.message;
      if (result.transaction) {
        const { tx, warning } = await prepareTransaction(this.env, context, result.transaction);
        this.transactions.push(tx);
        if (warning) message += `\n${warning}`;
      }
      if (result.chainSwitch) {
        this.chainSwitch = result.chainSwitch;
        context.chainId = result.chainSwitch;
      }
      if (result.suggestions?.length) this.suggestions = result.suggestions;
      if (result.metadata) this.metadata = { ...this.metadata, ...result.metadata };
      if (name === "get_swap_quote" || name === "build_vault_swap") {
        this.dexProvider = String(args.dex || "0x").toLowerCase() === "uniswap" ? "Uniswap" : "0x";
      } else if (name.startsWith("gmx_")) {
        this.dexProvider = "GMX";
      } else if (name.startsWith("hyperliquid_")) {
        this.dexProvider = "Hyperliquid";
      } else if (name.startsWith("lighter_")) {
        this.dexProvider = "Lighter";
      }
      if (toolPayment) {
        await settleTelegramPayment(this.env, toolPayment, {
          [SETTLEMENT_OVERRIDES_HEADER]: JSON.stringify({ amount: getToolX402Price(name) }),
        });
      }
      this.toolResults.push({
        name,
        arguments: args,
        result: message,
        error: false,
        metadata: result.metadata,
      });
      return {
        message,
        chainSwitch: result.chainSwitch,
        suggestions: result.suggestions,
        metadata: result.metadata,
        selfContained: result.selfContained,
      };
    } catch (error) {
      const revertData = getRevertDataFromError(error);
      const decoded = revertData ? decodeRevertData(revertData) : null;
      const message = `Error: ${decoded || sanitizeError(error instanceof Error ? error.message : String(error))}`;
      this.toolResults.push({ name, arguments: args, result: message, error: true });
      return { message, error: true };
    }
  }

  private recordUsage(usage: unknown): void {
    if (!usage) return;
    this.usageReported = true;
    const normalized = usage as {
      inputTokens?: number | { total?: number; cacheRead?: number };
      outputTokens?: number | { total?: number };
      cachedInputTokens?: number;
    };
    this.usage.inputTokens += typeof normalized.inputTokens === "number"
      ? normalized.inputTokens
      : normalized.inputTokens?.total ?? 0;
    this.usage.cachedInputTokens += normalized.cachedInputTokens
      ?? (typeof normalized.inputTokens === "object" ? normalized.inputTokens.cacheRead ?? 0 : 0);
    this.usage.outputTokens += typeof normalized.outputTokens === "number"
      ? normalized.outputTokens
      : normalized.outputTokens?.total ?? 0;
  }

  onStepEnd(ctx: StepContext): void {
    this.recordUsage(ctx.usage);
  }

  async onChatResponse(result: Parameters<Think["onChatResponse"]>[0]): Promise<void> {
    const preview = result.message.parts
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("");
    const conversationId = this.name.startsWith("chat:") ? this.name.slice(5) : undefined;
    await recordConversationTurn(
      this.env,
      this.configuration.context.operatorAddress,
      conversationId,
      preview,
      this.inputMessages.filter((message) => message.role === "user").at(-1)?.content,
    );
    if (!this.internalPayment || result.status !== "completed") return;
    const payment = this.internalPayment;
    this.internalPayment = undefined;
    const artifacts = await this.getTurnArtifacts();
    const response: ChatResponse = {
      reply: await this.replyFromParts(result.message.parts),
      toolCalls: artifacts.toolCalls,
      modelsUsed: artifacts.modelsUsed,
      finalModel: artifacts.finalModel,
      usage: artifacts.usage,
    };
    const amount = estimateInferenceCost(this.inputMessages, response);
    if (this.budgetReserved) {
      await settleInferenceBudget(this.env, this.configuration.context.operatorAddress!, priceToAmount(amount));
      this.budgetReserved = false;
    }
    await settleTelegramPayment(this.env, payment, {
      [SETTLEMENT_OVERRIDES_HEADER]: JSON.stringify({ amount }),
    });
  }

  onChatError(error: unknown): unknown {
    this.internalPayment = undefined;
    if (this.budgetReserved) {
      this.budgetReserved = false;
      this.ctx.waitUntil(
        releaseInferenceBudget(this.env, this.configuration.context.operatorAddress!).catch(() => {}),
      );
    }
    return error;
  }

  async getTurnArtifacts(): Promise<ThinkTurnArtifacts> {
    return {
      transactions: this.transactions,
      toolCalls: this.toolResults,
      chainSwitch: this.chainSwitch,
      suggestions: this.suggestions,
      metadata: this.metadata,
      dexProvider: this.dexProvider,
      usage: this.usageReported ? { ...this.usage } : undefined,
      modelsUsed: [...this.modelsUsed],
      finalModel: this.configuration.aiModel || DEFAULT_MODEL,
    };
  }

  @callable()
  async getBrowserResponse(): Promise<ChatResponse> {
    const artifacts = await this.getTurnArtifacts();
    const message = (await this.getMessages()).filter((item) => item.role === "assistant").at(-1);
    const response: ChatResponse = {
      reply: message ? await this.replyFromParts(message.parts) : "The agent could not complete this turn.",
      toolCalls: artifacts.toolCalls,
      transaction: artifacts.transactions.at(-1),
      transactions: artifacts.transactions.length ? artifacts.transactions : undefined,
      chainSwitch: artifacts.chainSwitch,
      suggestions: artifacts.suggestions,
      metadata: artifacts.metadata,
      dexProvider: artifacts.dexProvider,
      usage: artifacts.usage,
      modelsUsed: artifacts.modelsUsed,
      finalModel: artifacts.finalModel,
    };
    return finalizeChatResponse(
      this.env,
      response,
      this.configuration.context,
      this.configuration.confirmExecution,
    );
  }

  replyFromParts(parts: Array<{ type: string }>): string {
    const text = parts
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("")
      .trim();
    const lastToolResult = [...this.toolResults].reverse().find((result) => !result.error && result.result);
    return guardUnbackedExecutionReply(text || lastToolResult?.result || "Done.");
  }
}
