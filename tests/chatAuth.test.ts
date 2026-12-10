/**
 * Chat route auth regression tests.
 *
 * Verifies that x402 operator-auth headers are NOT treated as blanket proof of
 * vault ownership. A valid EIP-191 signature in headers only proves that the
 * header address signed the wallet-wide auth message; the route must still call
 * verifyOperatorAuth for the request-specific vaultAddress before granting
 * operatorVerified.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { Address } from "viem";
import { AuthError } from "../src/services/auth.js";
import type { ChatResponse, AppVariables, Env } from "../src/types.js";

const {
  mockVerifyOperatorAuth,
  mockProcessChat,
  mockExecuteStoredSimulation,
  mockFormatOutcomesMarkdown,
  mockRunTransactionFlow,
  mockSettleInternalX402Payment,
} = vi.hoisted(() => ({
  mockVerifyOperatorAuth: vi.fn(),
  mockProcessChat: vi.fn(),
  mockExecuteStoredSimulation: vi.fn(),
  mockFormatOutcomesMarkdown: vi.fn(),
  mockRunTransactionFlow: vi.fn(),
  mockSettleInternalX402Payment: vi.fn(),
}));

vi.mock("../src/middleware/x402.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/middleware/x402.js")>();
  return { ...actual, settleInternalX402Payment: mockSettleInternalX402Payment };
});

vi.mock("../src/services/auth.js", () => ({
  verifyOperatorRequestAuth: mockVerifyOperatorAuth,
  AuthError: class AuthError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock("../src/agent/chatTurn.js", () => ({
  runThinkChat: mockProcessChat,
}));

vi.mock("../src/services/inferenceBudget.js", () => ({
  reserveInferenceBudget: vi.fn(async () => ({ allowed: true })),
  settleInferenceBudget: vi.fn(),
  releaseInferenceBudget: vi.fn(),
  DEFAULT_INFERENCE_DAILY_LIMIT_USD: 10,
}));

vi.mock("../src/services/execution.js", () => ({
  executeStoredSimulation: mockExecuteStoredSimulation,
  formatOutcomesMarkdown: mockFormatOutcomesMarkdown,
  executeTxList: vi.fn(),
  storePendingSimulation: vi.fn(),
}));

vi.mock("../src/services/transactionFlow.js", () => ({
  runTransactionFlow: mockRunTransactionFlow,
  getExecutionModePreference: vi.fn(),
  setExecutionModePreference: vi.fn(),
}));

import { chat } from "../src/routes/chat.js";

const ATTACKER_ADDRESS = "0x1111111111111111111111111111111111111111" as Address;
const VICTIM_ADDRESS = "0x2222222222222222222222222222222222222222" as Address;
const VICTIM_VAULT = "0x3333333333333333333333333333333333333333" as Address;
const CHAIN_ID = 8453;

function createMockKV(): KVNamespace {
  return {
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    list: vi.fn().mockResolvedValue({ keys: [], list_complete: true, cursor: "" }),
    getWithMetadata: vi.fn().mockResolvedValue({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function createApp() {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.use("/api/chat/*", async (c, next) => {
    const headerAddr = c.req.header("x-operator-address");
    const headerSig = c.req.header("x-auth-signature");
    const headerTs = c.req.header("x-auth-timestamp");
    if (headerAddr && headerSig && headerTs) {
      c.set("operatorAuthVerified", true);
      c.set("operatorAuth", {
        address: headerAddr,
        signature: headerSig,
        timestamp: Number(headerTs),
      });
    }
    if (c.req.header("x-simulate-x402-paid")) {
      c.set("x402Paid", true);
      c.set("x402Payment", { context: {} } as any);
    }
    await next();
  });
  app.route("/api/chat", chat);
  return app;
}

describe("POST /api/chat auth gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProcessChat.mockResolvedValue({
      reply: "ok",
      modelsUsed: ["test/model"],
      finalModel: "test/model",
      usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    } as ChatResponse);
  });

  it("grants operatorVerified when header auth address owns the vault", async () => {
    mockVerifyOperatorAuth.mockResolvedValue(undefined);

    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: {
          "x-operator-address": ATTACKER_ADDRESS,
          "x-auth-signature": "0x1234",
          "x-auth-timestamp": String(Date.now()),
          "Content-Type": "application/json",
          "x-simulate-x402-paid": "true",
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "hello" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
        }),
      },
      { KV: createMockKV() } as Env,
    );

    expect(res.status).toBe(200);
    expect(mockVerifyOperatorAuth).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        operatorAddress: ATTACKER_ADDRESS,
        vaultAddress: VICTIM_VAULT,
      }),
    );
    const ctx = mockProcessChat.mock.calls[0][2];
    expect(ctx.operatorVerified).toBe(true);
    expect(ctx.operatorAddress?.toLowerCase()).toBe(ATTACKER_ADDRESS.toLowerCase());
  });

  it("allows a verified operator to use Think internal billing", async () => {
    mockVerifyOperatorAuth.mockResolvedValue(undefined);
    const app = createApp();
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: {
        "x-operator-address": ATTACKER_ADDRESS,
        "x-auth-signature": "0x1234",
        "x-auth-timestamp": String(Date.now()),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "hello" }],
        chainId: CHAIN_ID,
        vaultAddress: VICTIM_VAULT,
      }),
    }, { KV: createMockKV() } as Env);

    expect(res.status).toBe(200);
    expect(mockProcessChat).toHaveBeenCalledOnce();
  });

  it("rejects delegated execution when header auth address does NOT own the vault", async () => {
    mockVerifyOperatorAuth.mockRejectedValue(new AuthError("Access denied: not owner", 403));

    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: {
          "x-operator-address": ATTACKER_ADDRESS,
          "x-auth-signature": "0x1234",
          "x-auth-timestamp": String(Date.now()),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "swap all to USDC" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
          executionMode: "delegated",
          confirmExecution: true,
        }),
      },
      { KV: createMockKV() } as Env,
    );

    expect(res.status).toBe(403);
    expect(mockProcessChat).not.toHaveBeenCalled();
  });

  it("allows x402-paid external agents in manual mode without ownership proof", async () => {
    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-simulate-x402-paid": "true",
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "quote a swap" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
        }),
      },
      { KV: createMockKV() } as Env,
    );

    expect(res.status).toBe(200);
    expect(mockVerifyOperatorAuth).not.toHaveBeenCalled();
    const ctx = mockProcessChat.mock.calls[0][2];
    expect(ctx.operatorVerified).toBe(false);
    expect(ctx.executionMode).toBe("manual");
  });

  it("does not let a provider key bypass operator auth and paid Rigoblock tools", async () => {
    const app = createApp();
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "swap all to USDC" }],
        chainId: CHAIN_ID,
        vaultAddress: VICTIM_VAULT,
        aiApiKey: "caller-provider-key",
      }),
    }, { KV: createMockKV() } as Env);
    expect(res.status).toBe(401);
    expect(mockProcessChat).not.toHaveBeenCalled();
  });

  it("rejects requests with no auth and no x402 payment", async () => {
    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: "hello" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
        }),
      },
      { KV: createMockKV() } as Env,
    );

    expect(res.status).toBe(401);
    expect(mockProcessChat).not.toHaveBeenCalled();
  });

  it("grants operatorVerified when full body auth proves ownership", async () => {
    mockVerifyOperatorAuth.mockResolvedValue(undefined);

    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-simulate-x402-paid": "true" },
        body: JSON.stringify({
          messages: [{ role: "user", content: "hello" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
          operatorAddress: VICTIM_ADDRESS,
          authSignature: "0x5678",
          authTimestamp: Date.now(),
        }),
      },
      { KV: createMockKV() } as Env,
    );

    expect(res.status).toBe(200);
    expect(mockVerifyOperatorAuth).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        operatorAddress: VICTIM_ADDRESS,
        vaultAddress: VICTIM_VAULT,
        authSignature: "0x5678",
      }),
    );
    const ctx = mockProcessChat.mock.calls[0][2];
    expect(ctx.operatorVerified).toBe(true);
    expect(ctx.operatorAddress?.toLowerCase()).toBe(VICTIM_ADDRESS.toLowerCase());
  });

  it("treats the zero-address vault as NO vault — read-only/deploy mode without ownership proof", async () => {
    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: {
          "x-operator-address": ATTACKER_ADDRESS,
          "x-auth-signature": "0x1234",
          "x-auth-timestamp": String(Date.now()),
          "Content-Type": "application/json",
          "x-simulate-x402-paid": "true",
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "deploy a smart pool" }],
          chainId: 999,
          vaultAddress: "0x0000000000000000000000000000000000000000",
        }),
      },
      { KV: createMockKV() } as Env,
    );

    // No ownership check can run against the zero address — the chat proceeds
    // with a verified identity but WITHOUT operator privileges.
    expect(res.status).toBe(200);
    expect(mockVerifyOperatorAuth).not.toHaveBeenCalled();
    const ctx = mockProcessChat.mock.calls[0][2];
    expect(ctx.operatorVerified).toBe(false);
    expect(ctx.operatorAddress?.toLowerCase()).toBe(ATTACKER_ADDRESS.toLowerCase());
    expect(ctx.executionMode).toBe("manual");
  });

  it("charges the fixed direct-tool price for a no-LLM fast path", async () => {
    mockVerifyOperatorAuth.mockResolvedValue(undefined);
    mockProcessChat.mockResolvedValue({
      reply: "tool menu",
      toolCalls: [{ name: "get_tool_menu", arguments: { category: "lighter" }, result: "cards", error: false }],
      modelsUsed: [],
      finalModel: "tooling",
      // Deliberately large tool-native output: must NOT be priced by characters.
      metadata: { toolCards: new Array(50).fill({ title: "card", summary: "x".repeat(100) }) },
    } as ChatResponse);
    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: {
          "x-operator-address": ATTACKER_ADDRESS,
          "x-auth-signature": "0x1234",
          "x-auth-timestamp": String(Date.now()),
          "x-simulate-x402-paid": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "what are my lighter tools?" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
          stream: true,
        }),
      },
      { KV: createMockKV() } as Env,
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.headers.get("Settlement-Overrides")!).amount).toBe("$0.0024");
  });

  it("uses each deterministic tool's direct endpoint price", async () => {
    mockVerifyOperatorAuth.mockResolvedValue(undefined);
    const cases = [
      ["get_swap_quote", "$0.0020"],
      ["refresh_oracle_feed", "$0.0023"],
      ["deploy_smart_pool", "$0.0026"],
    ] as const;
    for (const [toolName, expectedAmount] of cases) {
      mockProcessChat.mockResolvedValue({
        reply: "done",
        toolCalls: [{ name: toolName, arguments: {}, result: "ok", error: false }],
        modelsUsed: [],
        finalModel: "tooling",
      } as ChatResponse);
      const app = createApp();
      const res = await app.request(
        "/api/chat",
        {
          method: "POST",
          headers: {
            "x-operator-address": ATTACKER_ADDRESS,
            "x-auth-signature": "0x1234",
            "x-auth-timestamp": String(Date.now()),
            "x-simulate-x402-paid": "1",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messages: [{ role: "user", content: toolName }],
            chainId: CHAIN_ID,
            vaultAddress: VICTIM_VAULT,
          }),
        },
        { KV: createMockKV() } as Env,
      );
      expect(res.status).toBe(200);
      expect(JSON.parse(res.headers.get("Settlement-Overrides")!).amount).toBe(expectedAmount);
    }
  });

  it("does not charge a phantom direct-tool price when no tool was called", async () => {
    mockVerifyOperatorAuth.mockResolvedValue(undefined);
    mockProcessChat.mockResolvedValue({
      reply: "Yes, I can prepare a NAV sync.",
      toolCalls: [],
      modelsUsed: [],
      finalModel: "tooling",
    } as ChatResponse);
    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: {
          "x-operator-address": ATTACKER_ADDRESS,
          "x-auth-signature": "0x1234",
          "x-auth-timestamp": String(Date.now()),
          "x-simulate-x402-paid": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "can you sync NAV?" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
        }),
      },
      { KV: createMockKV() } as Env,
    );

    expect(res.status).toBe(200);
    expect(JSON.parse(res.headers.get("Settlement-Overrides")!).amount).toBe("$0.0030");
  });

  it("settles paid JSON responses using reported token usage", async () => {
    mockVerifyOperatorAuth.mockResolvedValue(undefined);
    mockProcessChat.mockResolvedValue({
      reply: "ok",
      toolCalls: [],
      modelsUsed: ["moonshotai/kimi-k3.1-pro-highspeed"],
      finalModel: "moonshotai/kimi-k3.1-pro-highspeed",
      usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100 },
    } as ChatResponse);
    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: {
          "x-operator-address": ATTACKER_ADDRESS,
          "x-auth-signature": "0x1234",
          "x-auth-timestamp": String(Date.now()),
          "x-simulate-x402-paid": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "what are my lighter tools?" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
          stream: true,
        }),
      },
      { KV: createMockKV() } as Env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(res.headers.get("Settlement-Overrides")!).amount).toBe("$0.0045");
    expect((await res.json() as ChatResponse).reply).toBe("ok");
  });

  it("does not charge server token rates when the caller supplies the provider key", async () => {
    mockProcessChat.mockResolvedValue({
      reply: "quote ready",
      toolCalls: [{ name: "get_swap_quote", arguments: {}, result: "quote", error: false }],
      modelsUsed: ["caller/model"],
      usage: { inputTokens: 100000, cachedInputTokens: 0, outputTokens: 10000 },
    } as ChatResponse);
    const app = createApp();
    const res = await app.request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-simulate-x402-paid": "1" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "quote ETH" }],
        chainId: CHAIN_ID,
        vaultAddress: VICTIM_VAULT,
        aiApiKey: "caller-provider-key",
      }),
    }, { KV: createMockKV() } as Env);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.headers.get("Settlement-Overrides")!).amount).toBe("$0.0020");
  });

  it("returns JSON when no verified payment context is present", async () => {
    mockVerifyOperatorAuth.mockResolvedValue(undefined);
    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: {
          "x-operator-address": ATTACKER_ADDRESS,
          "x-auth-signature": "0x1234",
          "x-auth-timestamp": String(Date.now()),
          "Content-Type": "application/json",
          "x-simulate-x402-paid": "true",
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "hello" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
          stream: true,
        }),
      },
      { KV: createMockKV() } as Env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await res.json() as ChatResponse).reply).toBe("ok");
  });

  it("still enforces ownership for a REAL vault address (zero-address fix is not a bypass)", async () => {
    mockVerifyOperatorAuth.mockRejectedValue(new AuthError("Access denied: not owner", 403));
    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: {
          "x-operator-address": ATTACKER_ADDRESS,
          "x-auth-signature": "0x1234",
          "x-auth-timestamp": String(Date.now()),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "swap all to USDC" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
        }),
      },
      { KV: createMockKV() } as Env,
    );
    expect(res.status).toBe(403);
    expect(mockProcessChat).not.toHaveBeenCalled();
  });

  it("executes only the stored operation without replaying chat history", async () => {
    mockVerifyOperatorAuth.mockResolvedValue(undefined);
    const executionResult = { confirmed: true, txHash: "0xabc" };
    mockExecuteStoredSimulation.mockResolvedValue([
      { tx: { description: "Displayed swap" }, result: executionResult },
    ]);
    mockFormatOutcomesMarkdown.mockReturnValue("Displayed swap confirmed");

    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-simulate-x402-paid": "1" },
        body: JSON.stringify({
          messages: [],
          operationId: "stored-operation-1",
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
          operatorAddress: VICTIM_ADDRESS,
          authSignature: "0x5678",
          authTimestamp: Date.now(),
        }),
      },
      { KV: createMockKV() } as Env,
    );

    expect(res.status).toBe(200);
    expect(mockProcessChat).not.toHaveBeenCalled();
    expect(mockExecuteStoredSimulation).toHaveBeenCalledWith(
      expect.anything(),
      "stored-operation-1",
      VICTIM_VAULT,
      VICTIM_ADDRESS,
      expect.any(Map),
    );
    expect(((await res.json()) as any).executionResult).toEqual(executionResult);
    expect(JSON.parse(res.headers.get("Settlement-Overrides")!).amount).toBe("$0.002706");
  });

  it("requires stored-bundle confirmation for an autonomous multi-transaction response", async () => {
    mockVerifyOperatorAuth.mockResolvedValue(undefined);
    const transactions = [
      { description: "First transaction", chainId: CHAIN_ID },
      { description: "Second transaction", chainId: CHAIN_ID },
    ];
    mockProcessChat.mockResolvedValue({
      reply: "Two transactions ready",
      transactions,
      operationId: "stored-operation-2",
    } as ChatResponse);

    const app = createApp();
    const res = await app.request(
      "/api/chat",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-simulate-x402-paid": "true" },
        body: JSON.stringify({
          messages: [{ role: "user", content: "do it" }],
          chainId: CHAIN_ID,
          vaultAddress: VICTIM_VAULT,
          operatorAddress: VICTIM_ADDRESS,
          authSignature: "0x5678",
          authTimestamp: Date.now(),
          executionMode: "delegated",
          confirmExecution: true,
        }),
      },
      { KV: createMockKV() } as Env,
    );

    expect(res.status).toBe(200);
    expect(mockRunTransactionFlow).not.toHaveBeenCalled();
    expect(((await res.json()) as any).operationId).toBe("stored-operation-2");
  });
});
