import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invokeToolCall: vi.fn(),
  prepareTransaction: vi.fn(),
  finalizeChatResponse: vi.fn(),
  sendMessage: vi.fn(),
  recordConversationTitle: vi.fn(),
  recordConversationTurn: vi.fn(),
  verifyOperatorOwnership: vi.fn(async () => undefined),
  signBillingPayment: vi.fn(),
  verifyInternalX402Payment: vi.fn(),
  reserveInferenceBudget: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("../src/llm/client.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/llm/client.js")>(),
  invokeToolCall: mocks.invokeToolCall,
}));
vi.mock("../src/services/transactionPrepare.js", () => ({
  prepareTransaction: mocks.prepareTransaction,
}));
vi.mock("../src/services/chatExecution.js", () => ({
  finalizeChatResponse: mocks.finalizeChatResponse,
}));
vi.mock("../src/services/telegram.js", () => ({
  sendMessage: mocks.sendMessage,
}));
vi.mock("../src/routes/conversations.js", () => ({
  recordConversationTitle: mocks.recordConversationTitle,
  recordConversationTurn: mocks.recordConversationTurn,
}));
vi.mock("../src/services/auth.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/services/auth.js")>(),
  verifyOperatorOwnership: mocks.verifyOperatorOwnership,
}));
vi.mock("../src/services/billing.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/services/billing.js")>(),
  signBillingPayment: mocks.signBillingPayment,
}));
vi.mock("../src/middleware/x402.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/middleware/x402.js")>(),
  verifyInternalX402Payment: mocks.verifyInternalX402Payment,
}));
vi.mock("../src/services/inferenceBudget.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/services/inferenceBudget.js")>(),
  reserveInferenceBudget: mocks.reserveInferenceBudget,
}));

import { RigoblockThink } from "../src/agent/RigoblockThink.js";
import { decoratedMethods } from "../node_modules/agents/dist/callable-decorator.js";

const context = {
  vaultAddress: "0x2222222222222222222222222222222222222222" as const,
  chainId: 1,
  isBrowserRequest: true,
  executionMode: "manual" as const,
};
const operatorAddress = "0x1111111111111111111111111111111111111111";

function browserAgent(): any {
  const agent: any = Object.create(RigoblockThink.prototype);
  Object.defineProperty(agent, "state", { value: { operatorAddress } });
  Object.defineProperty(agent, "name", { value: "chat:test", writable: true, configurable: true });
  Object.defineProperty(agent, "messages", { value: [], writable: true });
  Object.defineProperty(agent, "ctx", {
    value: {
      id: { toString: () => "test-agent-id" },
      storage: {
        kv: {
          get: vi.fn(async () => undefined),
          put: vi.fn(async () => undefined),
          delete: vi.fn(async () => undefined),
        },
      },
    },
    writable: true,
  });
  return agent;
}

function artifacts() {
  return {
    transactions: [],
    toolCalls: [],
    toolFingerprints: new Set<string>(),
    toolResults: new Map<string, unknown>(),
    modelsUsed: new Set<string>(),
  };
}

describe("RigoblockThink native turn configuration", () => {
  it("keeps internal Telegram administration off client WebSocket RPC", () => {
    const methods = decoratedMethods(Object.create(RigoblockThink.prototype));
    expect(methods.has("setTelegramConfiguration")).toBe(false);
    expect(methods.has("resetTelegramThread")).toBe(false);
    expect(methods.has("getBrowserResponse")).toBe(true);
  });

  it("verifies the durable browser operator on the requested chain", async () => {
    const agent = browserAgent();
    const configuration = await agent.resolveConfiguration({ body: { context } });
    expect(configuration.context.operatorAddress).toBe(operatorAddress);
    expect(configuration.context.operatorVerified).toBe(true);
    expect(configuration.internalPayment).toBe(true);
    expect(mocks.verifyOperatorOwnership).toHaveBeenCalledWith({
      operatorAddress,
      vaultAddress: context.vaultAddress,
      preferredChainId: context.chainId,
    });
  });

  it("ignores stored Telegram state and client-supplied verification and payment flags on browser chats", async () => {
    const agent = browserAgent();
    agent.ctx.storage.kv.get = vi.fn(async () => ({
      context: {
        vaultAddress: context.vaultAddress,
        chainId: context.chainId,
        operatorAddress: "0x9999999999999999999999999999999999999999",
        operatorVerified: false,
      },
      internalPayment: false,
      externalPayment: true,
    }));
    const configuration = await agent.resolveConfiguration({
      body: {
        context: {
          ...context,
          operatorAddress: "0x9999999999999999999999999999999999999999",
          operatorVerified: false,
        },
        internalPayment: false,
        externalPayment: true,
      },
    });
    expect(agent.ctx.storage.kv.get).not.toHaveBeenCalled();
    expect(configuration.context.operatorAddress).toBe(operatorAddress);
    expect(configuration.context.operatorVerified).toBe(true);
    expect(configuration.internalPayment).toBe(true);
    expect(configuration.externalPayment).toBe(false);
  });

  it("rejects a browser turn when the authenticated wallet does not own the vault", async () => {
    const agent = browserAgent();
    mocks.verifyOperatorOwnership.mockRejectedValueOnce(new Error("Access denied"));
    await expect(agent.resolveConfiguration({ body: { context } })).rejects.toThrow("Access denied");
  });

  it("configures the native per-thread sub-agent from the messenger event", async () => {
    const agent = browserAgent();
    const setTelegramConfiguration = vi.fn();
    agent.subAgent = vi.fn(async () => ({ setTelegramConfiguration }));
    agent.env = {
      TELEGRAM_BOT_TOKEN: "token",
      TELEGRAM_BOT_USERNAME: "RigoVibeBot",
      TELEGRAM_WEBHOOK_SECRET: "secret",
      KV: {
        get: vi.fn(async () => JSON.stringify({
          telegramUserId: 106610228,
          operatorAddress,
          vaults: [{
            address: context.vaultAddress,
            chainId: 8453,
            name: "Pool",
            operatorAddress,
          }],
          activeVaultIndex: 0,
          authVersion: 3,
        })),
      },
    };
    const messenger = agent.getMessengers().telegram;
    const target = await messenger.conversation({
      messengerId: "telegram",
      message: { author: { userId: "106610228" } },
      thread: { id: "telegram:106610228" },
    });
    expect(target).toEqual({ target: "subagent", name: "messenger:telegram:telegram:106610228" });
    expect(agent.subAgent).toHaveBeenCalledWith(RigoblockThink, "messenger:telegram:telegram:106610228");
    expect(setTelegramConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      chainId: 8453,
      isBrowserRequest: false,
      operatorAddress,
    }));
  });

  it("verifies stored Telegram ownership and derives payment internally", async () => {
    const agent = browserAgent();
    Object.defineProperty(agent, "name", { value: "messenger:telegram:telegram:106610228" });
    const stored = {
      ...context,
      chainId: 8453,
      operatorAddress,
      isBrowserRequest: false,
    };
    agent.ctx.storage.kv.get = vi.fn(async () => stored);
    expect(await agent.resolveConfiguration({})).toEqual({
      context: { ...stored, operatorVerified: true },
      internalPayment: true,
      externalPayment: false,
    });
    expect(mocks.verifyOperatorOwnership).toHaveBeenCalledWith({
      operatorAddress,
      vaultAddress: stored.vaultAddress,
      preferredChainId: 8453,
    });
  });

  it("passes the shared tool error response to Think without rewriting it", async () => {
    const agent = browserAgent();
    const revert = "0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000568656c6c6f000000000000000000000000000000000000000000000000000000";
    mocks.invokeToolCall.mockRejectedValue(new Error(`execution reverted: ${revert}`));
    const result = await agent.executeRigoblockTool({ context }, artifacts(), "get_swap_quote", {});
    expect(result.error).toEqual({
      code: "TOOL_EXECUTION_FAILED",
      message: "Contract reverted: hello",
      status: 500,
    });
    expect(result.message).toBe("Contract reverted: hello");
  });

  it("delivers safety-setting confirmations through Think notices", async () => {
    const agent = browserAgent();
    agent.deliverNotice = vi.fn();
    const message = "✅ Swap Shield tolerance temporarily set to 30% for 10 minutes.";
    mocks.invokeToolCall.mockResolvedValue({ message });
    await agent.executeRigoblockTool({ context }, artifacts(), "set_swap_shield_tolerance", { tolerance: "30%" });
    expect(agent.deliverNotice).toHaveBeenCalledWith(message, { informModel: true });
  });

  it("executes an identical tool request only once per turn", async () => {
    mocks.invokeToolCall.mockClear();
    mocks.prepareTransaction.mockClear();
    const agent = browserAgent();
    const turnArtifacts = artifacts();
    const transaction = {
      from: operatorAddress,
      to: context.vaultAddress,
      data: "0xac9650d8",
      value: "0x0",
      chainId: 1,
      gas: "0x5208",
      maxFeePerGas: "0x1",
      maxPriorityFeePerGas: "0x1",
      description: "Swap",
      navShieldChecked: true,
    };
    mocks.invokeToolCall.mockResolvedValue({
      message: "Swap ready",
      transaction: { to: context.vaultAddress, data: "0xac9650d8", value: "0x0", description: "Swap" },
    });
    mocks.prepareTransaction.mockResolvedValue({ tx: transaction });

    const first = await agent.executeRigoblockTool({ context }, turnArtifacts, "get_swap_quote", { amount: "1" });
    const second = await agent.executeRigoblockTool({ context }, turnArtifacts, "get_swap_quote", { amount: "1" });

    expect(second).toBe(first);
    expect(mocks.invokeToolCall).toHaveBeenCalledOnce();
    expect(mocks.prepareTransaction).toHaveBeenCalledOnce();
    expect(turnArtifacts.transactions).toEqual([transaction]);
    expect(turnArtifacts.toolCalls).toHaveLength(1);
  });

  it("does not reserve server-paid inference when the user supplies a provider key", async () => {
    const agent = browserAgent();
    const configuration = await agent.resolveConfiguration({
      body: { context, aiApiKey: "user-provider-key" },
    });
    expect(configuration.internalPayment).toBe(false);
  });

  it("verifies internal x402 payment before inference and retains it for settlement", async () => {
    const agent = browserAgent();
    agent.env = { KV: { get: vi.fn(async () => null) } };
    mocks.signBillingPayment.mockResolvedValue({ paymentSignature: "signed-payment" });
    mocks.verifyInternalX402Payment.mockResolvedValue({ type: "payment-verified" });
    const configuration = {
      context: { ...context, operatorAddress, operatorVerified: true },
      internalPayment: true,
      externalPayment: false,
    };

    await agent.preflightBilling(configuration, "turn-paid");

    expect(mocks.signBillingPayment).toHaveBeenCalledWith(agent.env, operatorAddress, "POST", "/api/chat");
    expect(mocks.verifyInternalX402Payment).toHaveBeenCalledWith(agent.env, "POST", "/api/chat", "signed-payment");
    expect(agent.ctx.storage.kv.put).toHaveBeenCalledWith("payment:turn-paid", "signed-payment");
    expect(mocks.signBillingPayment.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.verifyInternalX402Payment.mock.invocationCallOrder[0],
    );
  });

  it("uses Think's server-stamped submission metadata for JSON turns", async () => {
    const agent = browserAgent();
    const submitted = {
      context: { ...context, operatorAddress, operatorVerified: true },
      internalPayment: false,
      externalPayment: true,
    };
    Object.defineProperty(agent, "activeTurnMetadata", {
      value: { rigoblock: submitted },
    });
    const configuration = await agent.resolveConfiguration({
      body: { context: { ...context, operatorAddress: "0x0000000000000000000000000000000000000000" } },
    });
    expect(configuration).toBe(submitted);
  });

  it("resolves the default Moonshot model through Cloudflare's native AI Gateway provider", () => {
    const agent = browserAgent();
    agent.env = { AI: {} };
    const model = agent.resolveModel("moonshotai/kimi-k3.1-pro-highspeed");
    expect(model).toBeDefined();
    expect(model.specificationVersion).toBe("v4");
  });

  it("resolves GLM through the same native model path without custom handling", () => {
    const agent = browserAgent();
    agent.env = { AI: {} };
    const model = agent.resolveModel("@cf/zai-org/glm-4.7-flash");
    expect(model).toBeDefined();
    expect(model.specificationVersion).toBe("v4");
  });

  it("defaults to DeepSeek V4.1 Flash through the same native model path", () => {
    const agent = browserAgent();
    agent.env = { AI: {} };
    const model = agent.resolveModel(agent.getModel());
    expect(model).toBeDefined();
    expect(model.modelId).toBe("@cf/deepseek-ai/deepseek-v4.1-flash-1017");
    expect(model.specificationVersion).toBe("v4");
  });

  it("enables Think-native session compaction", () => {
    const agent = browserAgent();
    const session = {
      onCompaction: vi.fn(() => session),
      compactAfter: vi.fn(() => session),
    };
    agent.configureSession(session);
    expect(session.onCompaction).toHaveBeenCalledOnce();
    expect(session.compactAfter).toHaveBeenCalledWith(80_000);
  });

  it("persists finish-event usage and artifacts in Think message metadata", async () => {
    const agent = browserAgent();
    Object.defineProperty(agent, "name", { value: "request:test" });
    Object.defineProperty(agent, "activeTurnMetadata", {
      value: { rigoblock: { context: { ...context, aiApiKey: "user-provider-key" }, aiApiKey: "user-provider-key" } },
    });
    const config = await agent.beforeTurn({
      requestId: "turn-1",
      continuation: false,
      messages: [{ role: "user", content: "hello" }],
      body: {},
    });
    const metadata = config.messageMetadata({
      part: {
        type: "finish",
        totalUsage: {
          inputTokens: 100,
          outputTokens: 20,
          inputTokenDetails: { cacheReadTokens: 40 },
        },
      },
    }).rigoblock;
    expect(metadata.requestId).toBe("turn-1");
    expect(metadata.usage).toEqual({ inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 });
    expect(metadata.context.aiApiKey).toBeUndefined();
    expect(config.tools.get_swap_quote).toBeDefined();
  });

  it("exposes the complete catalog through getTools and binds execution to the active turn", async () => {
    const agent = browserAgent();
    Object.defineProperty(agent, "name", { value: "request:test" });
    Object.defineProperty(agent, "activeTurnMetadata", {
      value: { rigoblock: { context, aiApiKey: "user-provider-key" } },
    });

    const config = await agent.beforeTurn({
      requestId: "turn-tools",
      continuation: false,
      messages: [{ role: "user", content: "sell 60 GRG for ETH on Base using 0x" }],
      body: {},
    });

    expect(config.tools.build_vault_swap).toBeDefined();
    expect(config.tools.verify_token).toBeDefined();
    expect(config.tools.hyperliquid_limit_order).toBeDefined();
    expect(config.tools.gmx_increase_position).toBeDefined();
    expect(config.activeTools).toContain("build_vault_swap");
    expect(config.activeTools).toContain("hyperliquid_limit_order");

    Object.defineProperty(agent, "activeTurn", { value: { requestId: "turn-tools" } });
    mocks.invokeToolCall.mockResolvedValue({ message: "Vault balance" });
    await config.tools.get_token_balance.execute({});
    expect(mocks.invokeToolCall).toHaveBeenCalledWith(agent.env, context, "get_token_balance", {});
  });

  it("delivers the shared stored operation as Telegram Execute and Cancel buttons", async () => {
    const agent = browserAgent();
    Object.defineProperty(agent, "name", { value: "messenger:telegram:telegram:106610228" });
    agent.env = { TELEGRAM_BOT_TOKEN: "token" };
    mocks.sendMessage.mockResolvedValue({});
    mocks.finalizeChatResponse.mockResolvedValue({ operationId: "operation-1" });
    await agent.onChatResponse({
      requestId: "turn-telegram",
      status: "completed",
      message: {
        id: "assistant-telegram",
        role: "assistant",
        parts: [{ type: "text", text: "Swap ready" }],
        metadata: {
          rigoblock: {
            transactions: [],
            toolCalls: [],
            context: { ...context, operatorAddress, isBrowserRequest: false },
            internalPayment: false,
            externalPayment: false,
            userProvider: false,
            finalModel: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
            modelsUsed: ["@cf/deepseek-ai/deepseek-v4.1-flash-1017"],
            usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 },
          },
        },
      },
    });
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      "token",
      106610228,
      expect.stringContaining("Transaction ready"),
      { inline_keyboard: [[
        { text: "✅ Execute", callback_data: "exec:operation-1" },
        { text: "❌ Cancel", callback_data: "cancel:operation-1" },
      ]] },
    );
  });

  it("finalizes and persists each turn response only once", async () => {
    const agent = browserAgent();
    const message = {
      id: "assistant-race",
      role: "assistant",
      parts: [{ type: "text", text: "Swap ready" }],
      metadata: {
        rigoblock: {
          requestId: "turn-race",
          transactions: [],
          toolCalls: [],
          context,
          internalPayment: false,
          externalPayment: false,
          userProvider: true,
          finalModel: "model",
          modelsUsed: ["model"],
        },
      },
    };
    let resolveResponse!: (value: { reply: string; operationId: string }) => void;
    mocks.finalizeChatResponse.mockClear();
    mocks.finalizeChatResponse.mockReturnValue(new Promise((resolve) => { resolveResponse = resolve; }));

    const first = agent.finalizedResponseForTurn(message);
    const second = agent.finalizedResponseForTurn(message);
    resolveResponse({ reply: "Swap ready", operationId: "operation-1" });
    expect(await first).toBe(await second);
    expect(mocks.finalizeChatResponse).toHaveBeenCalledOnce();
    expect(agent.ctx.storage.kv.put).toHaveBeenCalledWith("response:turn-race", { reply: "Swap ready", operationId: "operation-1" });

    agent.ctx.storage.kv.get = vi.fn(async () => ({ reply: "Swap ready", operationId: "operation-1" }));
    mocks.finalizeChatResponse.mockClear();
    expect(await agent.finalizedResponseForTurn(message)).toEqual({ reply: "Swap ready", operationId: "operation-1" });
    expect(mocks.finalizeChatResponse).not.toHaveBeenCalled();
  });

  it("preserves proposal details when recording an execution receipt", async () => {
    const agent = browserAgent();
    const transaction = { description: "Sell 60 GRG", chainId: 8453 };
    agent.ctx.storage.kv.get = vi.fn(async () => ({ reply: "Swap ready", transaction, operationId: "operation-1" }));
    agent.ctx.storage.kv.put = vi.fn(async () => undefined);
    const executionResult = { confirmed: true, chainId: 8453, txHash: `0x${"a".repeat(64)}` };
    const response = await agent.recordBrowserExecution("turn-1", { executionResult });
    expect(response.transaction).toBe(transaction);
    expect(response.executionResult).toBe(executionResult);
    expect(agent.ctx.storage.kv.put).toHaveBeenCalledWith("response:turn-1", expect.objectContaining({ transaction, executionResult }));
  });

  it("keeps Think error handling synchronous and schedules budget cleanup", () => {
    const agent = browserAgent();
    const kv = {
      get: vi.fn(async () => operatorAddress),
      delete: vi.fn(async () => undefined),
    };
    agent.ctx = { storage: { kv }, waitUntil: vi.fn() };
    const failure = new Error("payment failed");
    const result = agent.onChatError(failure, { requestId: "turn-1" });
    expect(result).toBe(failure);
    expect(kv.get).toHaveBeenCalledWith("budget:turn-1");
    expect(agent.ctx.waitUntil).toHaveBeenCalledOnce();
  });

});
