import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppVariables, Env } from "../src/types.js";

const OWNER = "0x1111111111111111111111111111111111111111";
const AGENT = "0x2222222222222222222222222222222222222222";
const VAULT = "0x3333333333333333333333333333333333333333";
const mocks = vi.hoisted(() => ({
  verifyOwnership: vi.fn(),
  syncWallet: vi.fn(),
  createWallet: vi.fn(),
  confirmDelegation: vi.fn(),
  telegramUserId: vi.fn(),
  chainFailures: new Set<number>(),
}));

vi.mock("../src/services/auth.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/services/auth.js")>(),
  verifyOperatorOwnership: mocks.verifyOwnership,
}));
vi.mock("../src/services/agentWallet.js", () => ({
  getAgentWalletInfo: vi.fn(async () => null),
  syncAgentWallet: mocks.syncWallet,
  createAgentWallet: mocks.createWallet,
  deleteAgentWallet: vi.fn(),
}));
vi.mock("../src/services/delegation.js", () => ({
  prepareDelegation: vi.fn(),
  confirmDelegation: mocks.confirmDelegation,
  revokeDelegation: vi.fn(),
  revokeDelegationOnChain: vi.fn(),
  getDelegationConfig: vi.fn(async () => null),
  saveDelegationConfig: vi.fn(),
  getActiveChains: vi.fn(() => []),
  getDelegableSelectors: vi.fn(async () => ["0x12345678"]),
  checkDelegationOnChain: vi.fn(async (chainId: number) => {
    if (mocks.chainFailures.has(chainId)) throw new Error("Origin is not on whitelist");
    return {
      allDelegated: true,
      delegatedSelectors: ["0x12345678"],
      undelegatedSelectors: [],
    };
  }),
  getChainDelegatee: vi.fn(() => AGENT),
  prepareRevocation: vi.fn(),
}));
vi.mock("../src/services/telegramPairing.js", () => ({
  getTelegramUser: vi.fn(),
  getTelegramUserIdByAddress: mocks.telegramUserId,
}));

import { delegation } from "../src/routes/delegation.js";

function appWithOperator(address?: string) {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  if (address) {
    app.use("*", async (c, next) => {
      c.set("operatorAuth", { address, signature: "", timestamp: 0, viaSession: true });
      await next();
    });
  }
  app.route("/api/delegation", delegation);
  return app;
}

const env = { KV: {} as KVNamespace } as Env;
const path = `/api/delegation/status?vaultAddress=${VAULT}&chainId=1&verify=true`;

describe("delegation status wallet recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.chainFailures.clear();
    mocks.verifyOwnership.mockResolvedValue(undefined);
    mocks.syncWallet.mockResolvedValue(null);
    mocks.createWallet.mockResolvedValue({
      address: AGENT,
      vaultAddress: VAULT,
      delegatedChains: [],
      createdAt: 1,
      walletChanged: false,
    });
    mocks.telegramUserId.mockResolvedValue(42);
  });

  it("restores the deterministic wallet and private status for an authenticated owner", async () => {
    const response = await appWithOperator(OWNER).request(path, {}, env);
    const body = await response.json() as any;

    expect(response.status).toBe(200);
    expect(mocks.createWallet).toHaveBeenCalledOnce();
    expect(mocks.confirmDelegation).toHaveBeenCalledWith(
      env,
      OWNER,
      VAULT,
      AGENT,
      1,
      ["0x12345678"],
      `0x${"0".repeat(64)}`,
    );
    expect(body.agentAddress).toBe(AGENT);
    expect(body.isActiveOnChain).toBe(true);
    expect(body.isOwner).toBe(true);
    expect(body.telegramPaired).toBe(true);
  });

  it("merges on-chain delegation from every supported chain", async () => {
    const response = await appWithOperator(OWNER).request(`${path}&allChains=true`, {}, env);
    const body = await response.json() as any;
    expect(response.status).toBe(200);
    expect(body.delegatedChains).toEqual([1, 10, 56, 130, 137, 999, 8453, 42161]);
    expect(Object.keys(body.allChainsStatus).sort()).toEqual(
      [1, 10, 56, 130, 137, 999, 8453, 42161].map(String).sort(),
    );
  });

  it("marks failed chain checks unavailable instead of silently reporting them inactive", async () => {
    mocks.chainFailures.add(1);
    const response = await appWithOperator(OWNER).request(`${path}&allChains=true`, {}, env);
    const body = await response.json() as any;

    expect(response.status).toBe(200);
    expect(body.allChainsStatus["1"]).toMatchObject({
      delegatedCount: 0,
      unavailable: true,
      error: "Origin is not on whitelist",
    });
    expect(body.delegatedChains).not.toContain(1);
    expect(body.delegatedChains).toContain(8453);
  });

  it("does not create a wallet for anonymous or non-owner callers", async () => {
    mocks.verifyOwnership.mockRejectedValue(new Error("not owner"));
    const response = await appWithOperator(OWNER).request(path, {}, env);
    const body = await response.json() as any;

    expect(mocks.createWallet).not.toHaveBeenCalled();
    expect(body.agentAddress).toBeNull();
    expect(body.isOwner).toBe(false);
    expect(body.telegramPaired).toBe(false);

    await appWithOperator().request(path, {}, env);
    expect(mocks.createWallet).not.toHaveBeenCalled();
  });
});
