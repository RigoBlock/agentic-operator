import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import type { AppVariables } from "../src/types.js";

const mocks = vi.hoisted(() => ({
  verifyOperatorRequestAuth: vi.fn(),
  verifyOperatorOwnership: vi.fn(),
  cancelPendingOperation: vi.fn(),
  getAgentByName: vi.fn(),
  resetTelegramThread: vi.fn(),
  telegramUserId: vi.fn(),
  executeStoredSimulation: vi.fn(),
  formatOutcomesMarkdown: vi.fn(),
}));

vi.mock("../src/services/auth.js", () => ({
  verifyOperatorRequestAuth: mocks.verifyOperatorRequestAuth,
  verifyOperatorOwnership: mocks.verifyOperatorOwnership,
  AuthError: class AuthError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock("agents", () => ({
  getAgentByName: mocks.getAgentByName,
}));

vi.mock("../src/services/telegramPairing.js", () => ({
  getTelegramUser: vi.fn(),
  getTelegramUserIdByAddress: mocks.telegramUserId,
}));

vi.mock("../src/services/execution.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/execution.js")>();
  return {
    ...actual,
    executeStoredSimulation: mocks.executeStoredSimulation,
    formatOutcomesMarkdown: mocks.formatOutcomesMarkdown,
  };
});

vi.mock("../src/services/pendingOperation.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/services/pendingOperation.js")>(),
  cancelPendingOperation: mocks.cancelPendingOperation,
}));

import { delegation } from "../src/routes/delegation.js";
import { ExecutionError } from "../src/services/executionError.js";

const VAULT = "0xCA35b7d915458EF540aDe6068dFe2F44E8fa733c";
const OPERATOR = "0xA0F9C380ad1E1be09046319fd907335B2B452B37";

function createMockKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function createApp(kv: KVNamespace) {
  const app = new Hono();
  app.route("/api/delegation", delegation);
  return app;
}

function requestBody(overrides: Record<string, unknown> = {}) {
  return {
    operatorAddress: OPERATOR,
    vaultAddress: VAULT,
    chainId: 8453,
    authSignature: "0xdeadbeef",
    authTimestamp: Date.now(),
    operationId: "operation-1",
    ...overrides,
  };
}

describe("POST /api/delegation/execute stored-operation boundary", () => {
  let app: Hono;
  let kv: KVNamespace;

  beforeEach(() => {
    vi.clearAllMocks();
    kv = createMockKV();
    app = createApp(kv);
    mocks.verifyOperatorRequestAuth.mockResolvedValue(undefined);
    mocks.verifyOperatorOwnership.mockResolvedValue(undefined);
    mocks.cancelPendingOperation.mockResolvedValue(undefined);
    mocks.resetTelegramThread.mockResolvedValue(undefined);
    mocks.getAgentByName.mockResolvedValue({ resetTelegramThread: mocks.resetTelegramThread });
    mocks.telegramUserId.mockResolvedValue(123);
    mocks.formatOutcomesMarkdown.mockReturnValue("Stored transaction confirmed");
    mocks.executeStoredSimulation.mockResolvedValue([
      {
        tx: { description: "Stored transaction" },
        result: { txHash: "0xabc", confirmed: true, chainId: 8453 },
      },
    ]);
  });

  it("rejects arbitrary caller-supplied calldata before authentication or broadcast", async () => {
    const { operationId, ...withoutOperation } = requestBody();
    const res = await app.request(
      "/api/delegation/execute",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...withoutOperation,
          transaction: { to: VAULT, data: "0xac9650d8", value: "0x0", chainId: 8453 },
        }),
      },
      { KV: kv } as any,
    );

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).code).toBe("OPERATION_REQUIRED");
    expect(mocks.verifyOperatorRequestAuth).not.toHaveBeenCalled();
    expect(mocks.executeStoredSimulation).not.toHaveBeenCalled();
  });

  it("authenticates and executes only the stored operation", async () => {
    const res = await app.request(
      "/api/delegation/execute",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestBody()),
      },
      { KV: kv } as any,
    );

    expect(res.status).toBe(200);
    expect(((await res.json()) as any).executionResult.confirmed).toBe(true);
    expect(mocks.verifyOperatorRequestAuth).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ operatorAddress: OPERATOR, vaultAddress: VAULT }),
    );
    expect(mocks.executeStoredSimulation).toHaveBeenCalledWith(
      expect.objectContaining({ KV: kv, requestCache: expect.any(Map) }),
      "operation-1",
      VAULT,
      OPERATOR,
      expect.any(Map),
    );
  });

  it("does not execute when stored-operation authentication fails", async () => {
    mocks.verifyOperatorRequestAuth.mockRejectedValue(new Error("unauthorized"));
    const res = await app.request(
      "/api/delegation/execute",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestBody()),
      },
      { KV: kv } as any,
    );

    expect(res.status).toBe(500);
    expect(mocks.executeStoredSimulation).not.toHaveBeenCalled();
  });

  it("cancels a stored operation for the authenticated vault owner", async () => {
    const authedApp = new Hono<{ Variables: AppVariables }>();
    authedApp.use("*", async (c, next) => {
      c.set("operatorAuth", { address: OPERATOR, signature: "", timestamp: 0, viaSession: true });
      await next();
    });
    authedApp.route("/api/delegation", delegation);
    const res = await authedApp.request(
      `/api/delegation/operation/operation-1?vaultAddress=${VAULT}&chainId=8453`,
      { method: "DELETE" },
      { KV: kv } as any,
    );

    expect(res.status).toBe(200);
    expect(mocks.verifyOperatorOwnership).toHaveBeenCalledWith({
      operatorAddress: OPERATOR,
      vaultAddress: VAULT,
      preferredChainId: 8453,
    });
    expect(mocks.cancelPendingOperation).toHaveBeenCalledWith(expect.objectContaining({ KV: kv }), "operation-1");
  });

  it("clears Think messenger history when resetting Telegram pairing", async () => {
    const res = await app.request(
      "/api/delegation/telegram-reset",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operatorAddress: OPERATOR,
          vaultAddress: VAULT,
          authSignature: "0xdeadbeef",
          authTimestamp: Date.now(),
        }),
      },
      { KV: kv, RIGOBLOCK_AGENT: {} } as any,
    );

    expect(res.status).toBe(200);
    expect(mocks.getAgentByName).toHaveBeenCalledWith({}, "telegram-v2");
    expect(mocks.resetTelegramThread).toHaveBeenCalledWith(123);
  });

  it("rejects an unknown or already-consumed operation", async () => {
    mocks.executeStoredSimulation.mockRejectedValue(
      new ExecutionError("Operation is unknown, expired, or already executed", "OPERATION_NOT_FOUND", true),
    );
    const res = await app.request(
      "/api/delegation/execute",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestBody()),
      },
      { KV: kv } as any,
    );

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).code).toBe("OPERATION_NOT_FOUND");
  });
});
