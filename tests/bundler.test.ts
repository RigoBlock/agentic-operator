/**
 * Bundler tests — Alchemy Smart Wallet execution helpers.
 *
 * These tests mock the Alchemy SDK and verify:
 *   - Chain-agnostic wallet API calls are routed to chain-specific endpoints
 *   - waitForCallsStatus timeouts are surfaced as pending results with callId
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Address, Hex } from "viem";

const mockAlchemyTransport = vi.hoisted(() => vi.fn());
const mockCreateSmartWalletClient = vi.hoisted(() => vi.fn());
const mockLocalAccountSigner = vi.hoisted(() => vi.fn());

vi.mock("@account-kit/infra", () => ({
  alchemy: mockAlchemyTransport,
  mainnet: { id: 1, name: "Ethereum", rpcUrls: { alchemy: { http: ["https://eth-mainnet.g.alchemy.com/v2"] } } },
  optimism: { id: 10, name: "Optimism", rpcUrls: { alchemy: { http: ["https://opt-mainnet.g.alchemy.com/v2"] } } },
  polygon: { id: 137, name: "Polygon", rpcUrls: { alchemy: { http: ["https://polygon-mainnet.g.alchemy.com/v2"] } } },
  base: { id: 8453, name: "Base", rpcUrls: { alchemy: { http: ["https://base-mainnet.g.alchemy.com/v2"] } } },
  arbitrum: { id: 42161, name: "Arbitrum", rpcUrls: { alchemy: { http: ["https://arb-mainnet.g.alchemy.com/v2"] } } },
  bsc: { id: 56, name: "BNB Chain", rpcUrls: { alchemy: { http: ["https://bnb-mainnet.g.alchemy.com/v2"] } } },
  sepolia: { id: 11155111, name: "Sepolia", rpcUrls: { alchemy: { http: ["https://eth-sepolia.g.alchemy.com/v2"] } } },
  baseSepolia: { id: 84532, name: "Base Sepolia", rpcUrls: { alchemy: { http: ["https://base-sepolia.g.alchemy.com/v2"] } } },
  unichainMainnet: { id: 130, name: "Unichain", rpcUrls: { alchemy: { http: ["https://unichain-mainnet.g.alchemy.com/v2"] } } },
  hyperliquid: { id: 999, name: "HyperEVM", rpcUrls: { alchemy: { http: ["https://hyperliquid-mainnet.g.alchemy.com/v2"] } } },
}));

vi.mock("@account-kit/wallet-client", () => ({
  createSmartWalletClient: mockCreateSmartWalletClient,
}));

vi.mock("@aa-sdk/core", () => ({
  LocalAccountSigner: mockLocalAccountSigner,
}));

import { executeSponsoredCalls, normalizeCallId } from "../src/services/bundler.js";

const AGENT_ACCOUNT = {
  address: "0xAgentWallet000000000000000000000000000000" as Address,
  type: "local",
  signMessage: vi.fn(),
  signTypedData: vi.fn(),
  signTransaction: vi.fn(),
  source: "custom",
} as unknown as import("viem/accounts").LocalAccount;

const CALL: import("../src/services/bundler.js").WalletCall = {
  to: "0xVault000000000000000000000000000000000000" as Address,
  data: "0xdeadbeef" as Hex,
  value: "0x0" as Hex,
};

const MOCK_CALL_ID = "0x9991089191de07f4d5d16967279af8c3e67eab9ed1d9213bf7392eff342ed923";

function makeMockClient(overrides: {
  prepareCalls?: () => Promise<unknown>;
  requestAccount?: () => Promise<unknown>;
  signPreparedCalls?: () => Promise<unknown>;
  sendPreparedCalls?: () => Promise<{ id: string }>;
  waitForCallsStatus?: () => Promise<unknown>;
} = {}) {
  return {
    prepareCalls: overrides.prepareCalls || vi.fn().mockResolvedValue({ prepared: true }),
    requestAccount: overrides.requestAccount || vi.fn().mockResolvedValue({ address: AGENT_ACCOUNT.address }),
    signPreparedCalls: overrides.signPreparedCalls || vi.fn().mockResolvedValue({ signed: true }),
    sendPreparedCalls: overrides.sendPreparedCalls || vi.fn().mockResolvedValue({ id: MOCK_CALL_ID }),
    waitForCallsStatus: overrides.waitForCallsStatus || vi.fn().mockResolvedValue({ status: "success", receipts: [] }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockLocalAccountSigner.mockImplementation(function () {
    return { getAddress: vi.fn().mockResolvedValue(AGENT_ACCOUNT.address) };
  });
});

describe("executeSponsoredCalls chain-specific routing", () => {
  it.each([
    [1, "eth-mainnet"],
    [10, "opt-mainnet"],
    [56, "bnb-mainnet"],
    [130, "unichain-mainnet"],
    [137, "polygon-mainnet"],
    [8453, "base-mainnet"],
    [42161, "arb-mainnet"],
    [11155111, "eth-sepolia"],
    [84532, "base-sepolia"],
  ])("routes wallet API calls to chain-specific Alchemy endpoint for chain %i", async (chainId, slug) => {
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient());

    await executeSponsoredCalls(AGENT_ACCOUNT, chainId, "policy-id", [CALL]);

    expect(mockAlchemyTransport).toHaveBeenCalledTimes(1);
    const alchemyConfig = mockAlchemyTransport.mock.calls[0][0];
    expect(alchemyConfig.apiKey).toBe("test-key");
    expect(alchemyConfig.rpcUrl).toBeUndefined();
    expect(alchemyConfig.chainAgnosticUrl).toBeUndefined();
    expect(alchemyConfig.fetchOptions.headers.Origin).toBe("https://trader.rigoblock.com");
  });
});

describe("executeSponsoredCalls gas parameter overrides", () => {
  it("passes gas overrides as hex strings to prepareCalls", async () => {
    const prepareCalls = vi.fn().mockResolvedValue({ prepared: true });
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ prepareCalls }));

    await executeSponsoredCalls(
      AGENT_ACCOUNT,
      8453,
      "policy-id",
      [CALL],
      100_000n,
      1_000_000_000n,
      500_000n,
    );

    expect(prepareCalls).toHaveBeenCalledTimes(1);
    const capabilities = prepareCalls.mock.calls[0][0].capabilities as Record<string, unknown>;
    expect(capabilities.gasParamsOverride).toEqual({
      callGasLimit: "0x186a0",
      maxFeePerGas: "0x3b9aca00",
      maxPriorityFeePerGas: "0x7a120",
    });
  });

  it("omits gas overrides when none are provided", async () => {
    const prepareCalls = vi.fn().mockResolvedValue({ prepared: true });
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ prepareCalls }));

    await executeSponsoredCalls(AGENT_ACCOUNT, 8453, "policy-id", [CALL]);

    const capabilities = prepareCalls.mock.calls[0][0].capabilities as Record<string, unknown>;
    expect(capabilities.gasParamsOverride).toBeUndefined();
    // The policy rides at client level (merged into prepare AND send), not
    // in per-request capabilities — required for BSO (Gas Sponsorship) policies.
    expect(capabilities.paymasterService).toBeUndefined();
  });

  it("passes the policy ID at client level so it rides on prepare AND send", async () => {
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient());

    await executeSponsoredCalls(AGENT_ACCOUNT, 8453, "policy-id", [CALL]);

    expect(mockCreateSmartWalletClient).toHaveBeenCalledTimes(1);
    expect(mockCreateSmartWalletClient.mock.calls[0][0].policyId).toBe("policy-id");
  });

  it("omits the client-level policy ID when an empty policyId is passed", async () => {
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient());

    await executeSponsoredCalls(AGENT_ACCOUNT, 8453, "", [CALL]);

    expect(mockCreateSmartWalletClient.mock.calls[0][0].policyId).toBeUndefined();
  });
});

describe("executeSponsoredCalls chains without Wallet-API 7702 support (HyperEVM)", () => {
  const NOT_CREATED_ERROR = new Error(
    "EIP-7702 is not enabled on HyperEVM. You must call wallet_requestAccount " +
    "to create a smart contract account address to use on this network.",
  );

  it("fails fast with an actionable error instead of retrying (prepareCalls)", async () => {
    const prepareCalls = vi.fn().mockRejectedValue(NOT_CREATED_ERROR);
    const requestAccount = vi.fn();
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ prepareCalls, requestAccount }));

    await expect(
      executeSponsoredCalls(AGENT_ACCOUNT, 999, "policy-id", [CALL]),
    ).rejects.toThrow("Sponsored gas is not available on chain 999");

    // wallet_requestAccount cannot activate on this chain — it must NOT be called.
    expect(requestAccount).not.toHaveBeenCalled();
    expect(prepareCalls).toHaveBeenCalledTimes(1);
  });

  it("matches the error when nested in an RPC error cause chain", async () => {
    const rpcError = new Error("RPC Request failed.", { cause: NOT_CREATED_ERROR });
    const prepareCalls = vi.fn().mockRejectedValue(rpcError);
    const requestAccount = vi.fn();
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ prepareCalls, requestAccount }));

    await expect(
      executeSponsoredCalls(AGENT_ACCOUNT, 999, "policy-id", [CALL]),
    ).rejects.toThrow("Sponsored gas is not available on chain 999");

    expect(requestAccount).not.toHaveBeenCalled();
  });

  it("fails fast when sendPreparedCalls (not prepareCalls) reports the missing account", async () => {
    const sendPreparedCalls = vi.fn().mockRejectedValue(NOT_CREATED_ERROR);
    const requestAccount = vi.fn();
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ sendPreparedCalls, requestAccount }));

    await expect(
      executeSponsoredCalls(AGENT_ACCOUNT, 999, "policy-id", [CALL]),
    ).rejects.toThrow("Sponsored gas is not available on chain 999");

    expect(requestAccount).not.toHaveBeenCalled();
    expect(sendPreparedCalls).toHaveBeenCalledTimes(1);
  });

  it("does not call requestAccount when prepareCalls succeeds directly", async () => {
    const prepareCalls = vi.fn().mockResolvedValue({ prepared: true });
    const requestAccount = vi.fn();
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ prepareCalls, requestAccount }));

    await executeSponsoredCalls(AGENT_ACCOUNT, 999, "policy-id", [CALL]);

    expect(requestAccount).not.toHaveBeenCalled();
    expect(prepareCalls).toHaveBeenCalledTimes(1);
  });

  it("rethrows non-activation errors unchanged", async () => {
    const prepareCalls = vi.fn().mockRejectedValue(new Error("paymaster policy rejected"));
    const requestAccount = vi.fn();
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ prepareCalls, requestAccount }));

    await expect(
      executeSponsoredCalls(AGENT_ACCOUNT, 999, "policy-id", [CALL]),
    ).rejects.toThrow("paymaster policy rejected");

    expect(requestAccount).not.toHaveBeenCalled();
    expect(prepareCalls).toHaveBeenCalledTimes(1);
  });
});

describe("executeSponsoredCalls sma-b fromAddress (HyperEVM non-7702 route)", () => {
  const SCA_ADDRESS = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;

  it("uses fromAddress as the prepareCalls `from` when provided", async () => {
    const prepareCalls = vi.fn().mockResolvedValue({ prepared: true });
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ prepareCalls }));

    await executeSponsoredCalls(AGENT_ACCOUNT, 999, "policy-id", [CALL], undefined, undefined, undefined, SCA_ADDRESS);

    expect(prepareCalls).toHaveBeenCalledTimes(1);
    expect(prepareCalls.mock.calls[0][0].from).toBe(SCA_ADDRESS);
  });

  it("defaults prepareCalls `from` to the signer address when fromAddress is omitted", async () => {
    const prepareCalls = vi.fn().mockResolvedValue({ prepared: true });
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ prepareCalls }));

    await executeSponsoredCalls(AGENT_ACCOUNT, 999, "policy-id", [CALL]);

    expect(prepareCalls).toHaveBeenCalledTimes(1);
    expect(prepareCalls.mock.calls[0][0].from).toBe(AGENT_ACCOUNT.address);
  });
});

describe("executeSponsoredCalls waitForCallsStatus timeout", () => {
  it("returns a pending result when waitForCallsStatus times out", async () => {
    const timeoutError = Object.assign(new Error("Timed out while waiting for call bundle"), {
      name: "WaitForCallsStatusTimeoutError",
    });

    mockCreateSmartWalletClient.mockReturnValue(
      makeMockClient({
        sendPreparedCalls: vi.fn().mockResolvedValue({ id: MOCK_CALL_ID }),
        waitForCallsStatus: vi.fn().mockRejectedValue(timeoutError),
      }),
    );

    const result = await executeSponsoredCalls(AGENT_ACCOUNT, 42161, "policy-id", [CALL]);

    expect(result.callId).toBe(MOCK_CALL_ID);
    expect(result.status).toBe("pending");
    expect(result.receipts).toBeUndefined();
  });

  it("re-throws non-timeout waitForCallsStatus errors", async () => {
    const otherError = new Error("Some bundler error");

    mockCreateSmartWalletClient.mockReturnValue(
      makeMockClient({
        sendPreparedCalls: vi.fn().mockResolvedValue({ id: MOCK_CALL_ID }),
        waitForCallsStatus: vi.fn().mockRejectedValue(otherError),
      }),
    );

    await expect(
      executeSponsoredCalls(AGENT_ACCOUNT, 42161, "policy-id", [CALL]),
    ).rejects.toThrow("Some bundler error");
  });

  it("uses a 30s timeout on Ethereum mainnet", async () => {
    const waitForCallsStatus = vi.fn().mockResolvedValue({ status: "success", receipts: [] });
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ waitForCallsStatus }));

    await executeSponsoredCalls(AGENT_ACCOUNT, 1, "policy-id", [CALL]);

    expect(waitForCallsStatus).toHaveBeenCalledWith(
      expect.objectContaining({ pollingInterval: 4_000, timeout: 30_000 }),
    );
  });

  it("uses a 1s poll interval and 15s timeout on L2s", async () => {
    const waitForCallsStatus = vi.fn().mockResolvedValue({ status: "success", receipts: [] });
    mockCreateSmartWalletClient.mockReturnValue(makeMockClient({ waitForCallsStatus }));

    await executeSponsoredCalls(AGENT_ACCOUNT, 42161, "policy-id", [CALL]);

    expect(waitForCallsStatus).toHaveBeenCalledWith(
      expect.objectContaining({ pollingInterval: 1_000, timeout: 15_000 }),
    );
  });

  it("accepts Alchemy's 69-byte callId without warning or inventing a UserOp hash", () => {
    const raw = `0x${"0".repeat(74)}${"1".repeat(64)}`;
    const normalized = normalizeCallId(raw);
    expect(normalized.callId).toBe(raw);
    expect(normalized.userOpHash).toBeUndefined();
    expect(normalized.warnings).toEqual([]);
  });

  it("logs a warning when sendPreparedCalls returns a non-standard callId length", async () => {
    const consoleSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const oddCallId = `0x${"0".repeat(65)}a`; // 66 hex chars — not 32 or 64 bytes
    mockCreateSmartWalletClient.mockReturnValue(
      makeMockClient({ sendPreparedCalls: vi.fn().mockResolvedValue({ id: oddCallId }) }),
    );

    await executeSponsoredCalls(AGENT_ACCOUNT, 42161, "policy-id", [CALL]);

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("unexpected callId length"),
    );
    consoleSpy.mockRestore();
  });
});
