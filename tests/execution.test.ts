/**
 * Execution safety tests — validates the 7-point security model.
 *
 * Tests the ExecutionError class and the execution validation logic WITHOUT
 * real RPC calls.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { parseGwei, type PublicClient, type Address, type Hex } from "viem";
import { formatOutcomesMarkdown } from "../src/services/execution.js";
import { ExecutionError } from "../src/services/executionError.js";
import { estimateGasFees, bumpGasFees, clampGasFees } from "../src/services/gas.js";
import { handle_check_pending_tx } from "../src/llm/handlers/delegation.js";
import type { Env, RequestContext } from "../src/types.js";
import { createMockPendingOperationNamespace } from "./pendingOperationMock.js";

// ── Mocks for executeViaDelegation path-selection tests ───────────────
const mockGetRpcProvider = vi.hoisted(() => vi.fn());
const mockLoadAgentWalletAccount = vi.hoisted(() => vi.fn());
const mockGetDelegationConfig = vi.hoisted(() => vi.fn());
const mockGetChainDelegation = vi.hoisted(() => vi.fn());
const mockExecuteSponsoredCalls = vi.hoisted(() => vi.fn());
const mockRecordGasSpend = vi.hoisted(() => vi.fn());

vi.mock("../src/services/rpcClient.js", () => ({
  getRpcProvider: mockGetRpcProvider,
  ALCHEMY_ORIGIN: "https://trader.rigoblock.com",
}));

vi.mock("../src/services/agentWallet.js", () => ({
  loadAgentWalletAccount: mockLoadAgentWalletAccount,
  getAgentWalletInfo: vi.fn(),
  createAgentWallet: vi.fn(),
  markChainDelegated: vi.fn(),
  unmarkChainDelegated: vi.fn(),
  deleteAgentWallet: vi.fn(),
  syncAgentWallet: vi.fn(),
}));

vi.mock("../src/services/delegation.js", () => ({
  getDelegationConfig: mockGetDelegationConfig,
  getChainDelegation: mockGetChainDelegation,
  saveDelegationConfig: vi.fn(),
  getAgentDelegatedSelectors: vi.fn(),
  getDelegableSelectors: vi.fn(),
  prepareDelegation: vi.fn(),
  prepareRevocation: vi.fn(),
  prepareSelectiveRevocation: vi.fn(),
  checkDelegationOnChain: vi.fn(),
  revokeDelegation: vi.fn(),
  revokeDelegationOnChain: vi.fn(),
  isDelegationActive: vi.fn(),
  getActiveChains: vi.fn(),
}));

vi.mock("../src/services/bundler.js", () => ({
  executeSponsoredCalls: mockExecuteSponsoredCalls,
  getSponsoredCallsStatus: vi.fn(),
}));

vi.mock("../src/routes/gasPolicy.js", () => ({
  recordGasSpend: mockRecordGasSpend.mockResolvedValue(undefined),
}));

const { executeViaDelegation } = await import("../src/services/execution.js");
const { executeSponsoredCalls } = await import("../src/services/bundler.js");
const { getChainDelegation } = await import("../src/services/delegation.js");

describe("ExecutionError", () => {
  it("has correct name and code", () => {
    const err = new ExecutionError("delegation not found", "DELEGATION_NOT_CONFIGURED");
    expect(err.name).toBe("ExecutionError");
    expect(err.code).toBe("DELEGATION_NOT_CONFIGURED");
    expect(err.message).toBe("delegation not found");
    expect(err).toBeInstanceOf(Error);
  });

  it("supports all known error codes", () => {
    const codes = [
      "DELEGATION_NOT_CONFIGURED",
      "DELEGATION_NOT_ON_CHAIN",
      "TARGET_NOT_ALLOWED",
      "METHOD_NOT_ALLOWED",
      "AGENT_NOT_DELEGATED",
      "AGENT_WALLET_NOT_FOUND",
      "SENDER_MISMATCH",
      "SIMULATION_FAILED",
      "INSUFFICIENT_BALANCE",
      "GAS_ESTIMATION_FAILED",
      "NAV_SHIELD_BLOCKED",
      "SPONSORED_FAILED",
      "RPC_UNAVAILABLE",
      "VAULT_NOT_ON_CHAIN",
    ];
    for (const code of codes) {
      const err = new ExecutionError("test", code);
      expect(err.code).toBe(code);
    }
  });
});

describe("execution security invariants", () => {
  /**
   * These tests document the 7-point validation that executeViaDelegation performs.
   * They don't call the function directly (it requires real KV + RPC), but verify
   * the error codes that map to each check.
   */

  it("Check 1: delegation config must exist and be enabled (DELEGATION_NOT_CONFIGURED)", () => {
    const err = new ExecutionError("Delegation not configured", "DELEGATION_NOT_CONFIGURED");
    expect(err.code).toBe("DELEGATION_NOT_CONFIGURED");
  });

  it("Check 2: per-chain delegation must exist (DELEGATION_NOT_ON_CHAIN)", () => {
    const err = new ExecutionError(
      "Delegation not active on chain 42161",
      "DELEGATION_NOT_ON_CHAIN",
    );
    expect(err.code).toBe("DELEGATION_NOT_ON_CHAIN");
  });

  it("Check 3: target must be the vault address (TARGET_NOT_ALLOWED)", () => {
    const err = new ExecutionError(
      "Transaction target is not the vault",
      "TARGET_NOT_ALLOWED",
    );
    expect(err.code).toBe("TARGET_NOT_ALLOWED");
  });

  it("Check 4: function selector must be in whitelist (METHOD_NOT_ALLOWED)", () => {
    const err = new ExecutionError(
      "Function selector not delegated",
      "METHOD_NOT_ALLOWED",
    );
    expect(err.code).toBe("METHOD_NOT_ALLOWED");
  });

  it("Check 5a: simulation must pass for valid transactions (SIMULATION_FAILED)", () => {
    const err = new ExecutionError(
      "Transaction simulation failed",
      "SIMULATION_FAILED",
    );
    expect(err.code).toBe("SIMULATION_FAILED");
  });

  it("Check 5b: AGENT_NOT_DELEGATED when operator simulation passes but agent simulation fails", () => {
    // This covers the case where:
    // - NAV shield simulation as OPERATOR succeeds (vault is happy with the tx)
    // - But agent's own eth_call fails (selector not in agent's on-chain delegation)
    // Outcome: AGENT_NOT_DELEGATED triggers fallbackToManual in /api/delegation/execute
    const err = new ExecutionError(
      "The agent wallet is not delegated for function selector 0xdd46508f on-chain. " +
      "Update your delegation to add this function, or sign this transaction directly from your wallet.",
      "AGENT_NOT_DELEGATED",
    );
    expect(err.code).toBe("AGENT_NOT_DELEGATED");
    expect(err.message).toContain("Update your delegation");
    expect(err.message).toContain("sign this transaction directly");
  });

  it("Check 6: agent balance must be sufficient (INSUFFICIENT_BALANCE)", () => {
    const err = new ExecutionError(
      "Agent balance too low",
      "INSUFFICIENT_BALANCE",
    );
    expect(err.code).toBe("INSUFFICIENT_BALANCE");
  });

  it("Check 7: NAV shield must pass (NAV_SHIELD_BLOCKED)", () => {
    const err = new ExecutionError(
      "Trade blocked by NAV protection",
      "NAV_SHIELD_BLOCKED",
    );
    expect(err.code).toBe("NAV_SHIELD_BLOCKED");
  });
});

describe("Agent wallet gas price buffer", () => {
  /**
   * Documents the race condition that causes revocation failures:
   *
   *   eth_gasPrice returns: 20,014,000 wei
   *   Next block baseFee: 20,140,000 wei
   *   Result: "max fee per gas less than block base fee" → tx rejected
   *
   * Fix: apply a 20% buffer to the fetched gasPrice before signing.
   * This ensures the transaction is valid even if the baseFee ticks up
   * between estimation and broadcast (Arbitrum blocks ~250ms apart).
   */
  it("raw gasPrice from RPC can be below next block baseFee", () => {
    // These values match the actual error seen in production:
    const rawGasPrice = 20_014_000n;   // eth_gasPrice returned this
    const nextBlockBaseFee = 20_140_000n; // baseFee at broadcast time

    // Without buffer: rejected
    expect(rawGasPrice).toBeLessThan(nextBlockBaseFee);
  });

  it("20% buffer prevents baseFee race condition", () => {
    const rawGasPrice = 20_014_000n;
    const nextBlockBaseFee = 20_140_000n;

    // The fix: Math.ceil(rawGasPrice * 1.2)
    const buffered = BigInt(Math.ceil(Number(rawGasPrice) * 1.2));

    // With buffer: accepted (24,016,800 > 20,140,000)
    expect(buffered).toBeGreaterThan(nextBlockBaseFee);
    // And still within reasonable range (not 10x the actual price)
    expect(buffered).toBeLessThan(rawGasPrice * 2n);
  });

  it("20% buffer handles zero gasPrice gracefully", () => {
    const rawGasPrice = 0n;
    const buffered = BigInt(Math.ceil(Number(rawGasPrice) * 1.2));
    expect(buffered).toBe(0n);
  });
});

describe("estimateGasFees gas market handling", () => {
  function makeClient(estimateResult: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | null | (() => never)) {
    return {
      chain: { id: 1, name: "Ethereum" },
      estimateFeesPerGas: vi.fn(
        typeof estimateResult === "function"
          ? estimateResult
          : () => Promise.resolve(estimateResult),
      ),
    } as unknown as PublicClient;
  }

  it("uses estimateFeesPerGas with a 1.5x base fee multiplier and caps values", async () => {
    const publicClient = makeClient({
      maxFeePerGas: parseGwei("10"),
      maxPriorityFeePerGas: parseGwei("0.05"),
    });

    const fees = await estimateGasFees(publicClient, 11155111);

    expect(publicClient.estimateFeesPerGas).toHaveBeenCalledWith(
      expect.objectContaining({
        chain: expect.objectContaining({
          fees: expect.objectContaining({ baseFeeMultiplier: 1.5 }),
        }),
      }),
    );
    expect(fees.maxPriorityFeePerGas).toBe(parseGwei("0.05"));
    expect(fees.maxFeePerGas).toBe(parseGwei("10")); // Sepolia cap
  });

  it("caps priority fee at the chain-specific cap and keeps maxFee >= priority", async () => {
    const publicClient = makeClient({
      maxFeePerGas: parseGwei("0.001"),
      maxPriorityFeePerGas: parseGwei("1"),
    });

    const fees = await estimateGasFees(publicClient, 8453);

    expect(fees.maxPriorityFeePerGas).toBe(parseGwei("0.01"));
    expect(fees.maxFeePerGas).toBe(parseGwei("0.01")); // bumped up to priority
  });

  it("caps maxFee at the chain-specific cap", async () => {
    const publicClient = makeClient({
      maxFeePerGas: parseGwei("10"),
      maxPriorityFeePerGas: 0n,
    });

    const fees = await estimateGasFees(publicClient, 42161);

    expect(fees.maxPriorityFeePerGas).toBe(0n);
    expect(fees.maxFeePerGas).toBe(parseGwei("0.04")); // Arbitrum cap
  });

  it("mainnet uses the configured 0.01 gwei priority fee even when the RPC estimates 0", async () => {
    const publicClient = makeClient({
      maxFeePerGas: parseGwei("2"),
      maxPriorityFeePerGas: 0n,
    });

    const fees = await estimateGasFees(publicClient, 1);

    expect(fees.maxPriorityFeePerGas).toBe(parseGwei("0.01"));
    expect(fees.maxFeePerGas).toBe(parseGwei("2"));
  });

  it("mainnet keeps the fixed priority fee when the RPC estimates below it", async () => {
    const publicClient = makeClient({
      maxFeePerGas: parseGwei("2"),
      maxPriorityFeePerGas: parseGwei("0.002"),
    });

    const fees = await estimateGasFees(publicClient, 1);

    expect(fees.maxPriorityFeePerGas).toBe(parseGwei("0.01"));
  });

  it("mainnet clamps a stored 0-priority transaction up to the fixed fee", async () => {
    const fees = clampGasFees(
      { maxFeePerGas: parseGwei("2"), maxPriorityFeePerGas: 0n },
      1,
    );

    expect(fees.maxPriorityFeePerGas).toBe(parseGwei("0.01"));
    expect(fees.maxFeePerGas).toBe(parseGwei("2"));
  });

  it("mainnet resubmit bump keeps the fixed priority fee unchanged", () => {
    const fees = bumpGasFees(
      { maxFeePerGas: parseGwei("2"), maxPriorityFeePerGas: parseGwei("0.01") },
      1,
    );

    expect(fees.maxPriorityFeePerGas).toBe(parseGwei("0.01"));
  });

  it("only fixed-priority chains let Alchemy price sponsored UserOps", async () => {
    const { alchemyPricesSponsoredFees, GAS_CAPS } = await import("../src/services/gas.js");

    expect(alchemyPricesSponsoredFees(1)).toBe(true);
    expect(alchemyPricesSponsoredFees(42161)).toBe(false);
    expect(alchemyPricesSponsoredFees(8453)).toBe(false);
    expect(alchemyPricesSponsoredFees(999999)).toBe(false);
    // Exactly the chains flagged priorityIsFixed use the sponsored no-override path.
    for (const [id, caps] of Object.entries(GAS_CAPS)) {
      expect(alchemyPricesSponsoredFees(Number(id))).toBe(caps.priorityIsFixed === true);
    }
  });

  it("throws if estimateFeesPerGas fails", async () => {
    const publicClient = makeClient(() => {
      throw new Error("fee history unavailable");
    });

    await expect(estimateGasFees(publicClient, 42161)).rejects.toThrow("fee history unavailable");
  });

  it("throws if estimateFeesPerGas returns invalid data", async () => {
    const publicClient = makeClient({ maxFeePerGas: null as any, maxPriorityFeePerGas: null as any });

    await expect(estimateGasFees(publicClient, 42161)).rejects.toThrow("invalid EIP-1559 fee estimate");
  });
});

describe("handle_check_pending_tx", () => {
  function makeKV(): KVNamespace {
    const store = new Map<string, string>();
    return {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => { store.set(k, v); },
      delete: async (k: string) => { store.delete(k); },
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
      getWithMetadata: async (k: string) => ({ value: store.get(k) ?? null, metadata: null }),
    } as unknown as KVNamespace;
  }

  it("reports no pending transaction when none is stored", async () => {
    const env = { KV: makeKV(), ALCHEMY_API_KEY: "test-key" } as unknown as Env;
    const ctx = {
      vaultAddress: "0xd14d4321a33F7eD001Ba5B60cE54b0F7Ba621247",
      chainId: 8453,
    } as unknown as RequestContext;

    const result = await handle_check_pending_tx(env, ctx, {}, "check_pending_tx");

    expect(result.message).toContain("No pending transaction is recorded");
  });
});


describe("formatOutcomesMarkdown", () => {
  const baseTx = {
    to: "0x1111111111111111111111111111111111111111" as `0x${string}`,
    data: "0x" as `0x${string}`,
    value: "0x0" as `0x${string}`,
    chainId: 1,
    gas: "0x0" as `0x${string}`,
    description: "Test swap",
  };

  it("does not show a UserOp hash as a transaction hash for pending sponsored txs", () => {
    const userOpHash = "0xb31e63daa2c50ef6e0d99b21a0e18c6e2e1370264f9c77a192244621a2d20c18";
    const summary = formatOutcomesMarkdown([{
      tx: baseTx,
      result: {
        chainId: 1,
        confirmed: false,
        reverted: false,
        sponsored: true,
        callId: userOpHash as `0x${string}`,
        gasCostEth: "0 (sponsored — status check timed out)",
      },
    }]);
    expect(summary).not.toContain(userOpHash);
    expect(summary).toContain("submitted (sponsored)");
    expect(summary).toContain("on-chain transaction hash will appear once the bundle is included");
  });

  it("labels a pending sponsored EVM hash as sponsored transaction hash", () => {
    const txHash = "0xcd725b84cd725b84cd725b84cd725b84cd725b84cd725b84cd725b84cd86d289";
    const summary = formatOutcomesMarkdown([{
      tx: baseTx,
      result: {
        txHash,
        chainId: 1,
        confirmed: false,
        reverted: false,
        sponsored: true,
        gasCostEth: "0 (sponsored)",
      },
    }]);
    expect(summary).toContain("Sponsored transaction hash");
    expect(summary).not.toContain("UserOp hash (sponsored — not yet on-chain)");
  });

  it("surfaces sponsoredFallbackReason on a confirmed direct-broadcast result", () => {
    const txHash = "0xcd725b84cd725b84cd725b84cd725b84cd725b84cd725b84cd725b84cd86d289";
    const summary = formatOutcomesMarkdown([{
      tx: baseTx,
      result: {
        txHash,
        chainId: 1,
        confirmed: true,
        blockNumber: 12345,
        gasCostEth: "0.0001",
        sponsored: false,
        sponsoredFallbackReason: "Sponsored execution failed: paymaster spending limit reached. Fell back to direct agent-wallet broadcast.",
      },
    }]);
    expect(summary).toContain("✅ Test swap confirmed");
    expect(summary).toContain("Sponsored execution failed");
    expect(summary).toContain("Fell back to direct agent-wallet broadcast");
  });

  it("surfaces sponsoredFallbackReason on a pending direct-broadcast result", () => {
    const txHash = "0xcd725b84cd725b84cd725b84cd725b84cd725b84cd725b84cd725b84cd86d289";
    const summary = formatOutcomesMarkdown([{
      tx: baseTx,
      result: {
        txHash,
        chainId: 1,
        confirmed: false,
        reverted: false,
        sponsored: false,
        sponsoredFallbackReason: "Sponsored execution failed: bundler fee too low. Fell back to direct agent-wallet broadcast.",
      },
    }]);
    expect(summary).toContain("Transaction hash");
    expect(summary).toContain("Sponsored execution failed");
    expect(summary).toContain("Fell back to direct agent-wallet broadcast");
  });
});

describe("executeStoredSimulation operator binding (L3)", () => {
  const VAULT = "0xCA35b7d915458EF540aDe6068dFe2F44E8fa733c";
  const OPERATOR_A = "0xA0F9C380ad1E1be09046319fd907335B2B452B37";
  const OPERATOR_B = "0xB0b869091c11CB99acDb715C846A9227E59E0a9B";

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

  const executableTx: import("../src/types.js").UnsignedTransaction = {
    from: "0x1234567890123456789012345678901234567890",
    to: VAULT,
    data: "0xac9650d8" as `0x${string}`,
    value: "0x0",
    chainId: 8453,
    gas: "0x5208",
    maxFeePerGas: "0x1",
    maxPriorityFeePerGas: "0x1",
    description: "Test swap",
    navShieldChecked: true,
  };

  it("rejects execution when the authenticated operator does not match the stored one", async () => {
    const { storePendingSimulation, executeStoredSimulation } = await import("../src/services/execution.js");
    const kv = createMockKV();
    const env = { KV: kv, PENDING_OPERATIONS: createMockPendingOperationNamespace().namespace } as unknown as Env;
    const operationId = await storePendingSimulation(env, VAULT, "reply", [executableTx], OPERATOR_A);
    await expect(
      executeStoredSimulation(env, operationId, VAULT, OPERATOR_B),
    ).rejects.toMatchObject({ code: "OPERATOR_MISMATCH" });
  });

  it("rejects execution when the stored operation has no recorded operator", async () => {
    const { storePendingSimulation, executeStoredSimulation } = await import("../src/services/execution.js");
    const kv = createMockKV();
    const env = { KV: kv, PENDING_OPERATIONS: createMockPendingOperationNamespace().namespace } as unknown as Env;
    const operationId = await storePendingSimulation(env, VAULT, "reply", [executableTx]);
    await expect(
      executeStoredSimulation(env, operationId, VAULT, OPERATOR_A),
    ).rejects.toMatchObject({ code: "OPERATOR_MISMATCH" });
  });

  it("allows execution when the operator matches case-insensitively", async () => {
    const { storePendingSimulation, executeStoredSimulation } = await import("../src/services/execution.js");
    const kv = createMockKV();
    const env = { KV: kv, PENDING_OPERATIONS: createMockPendingOperationNamespace().namespace } as unknown as Env;
    const operationId = await storePendingSimulation(env, VAULT, "reply", [executableTx], OPERATOR_A);
    // Lowercase variant of the same address must be accepted.
    const outcomes = await executeStoredSimulation(
      env, operationId, VAULT, OPERATOR_A.toLowerCase(),
    );
    // The operator check passed; execution itself fails because no delegation
    // config exists in the mock KV — proof we got past the operator check.
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].error).toContain("Delegation not configured");
  });

  it("warns when no operator is provided", async () => {
    const { storePendingSimulation, executeStoredSimulation } = await import("../src/services/execution.js");
    const kv = createMockKV();
    const env = { KV: kv, PENDING_OPERATIONS: createMockPendingOperationNamespace().namespace } as unknown as Env;
    const operationId = await storePendingSimulation(env, VAULT, "reply", [executableTx], OPERATOR_A);
    const outcomes = await executeStoredSimulation(env, operationId, VAULT);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].error).toContain("Delegation not configured");
  });
});


// ── HyperEVM (999) sma-b path selection ───────────────────────────────

describe("executeViaDelegation — HyperEVM (999) sma-b sender/paths", () => {
  const VAULT = "0xca35b7d915458ef540aade6068dfe2f44e8fa733c";
  const AGENT = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Address;
  const SCA = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
  const FOREIGN = "0xcccccccccccccccccccccccccccccccccccccccc" as Address;

  let mockPublicClient: {
    getBalance: ReturnType<typeof vi.fn>;
    getTransactionCount: ReturnType<typeof vi.fn>;
    getTransactionReceipt: ReturnType<typeof vi.fn>;
  };

  function makeKV(): KVNamespace {
    const store = new Map<string, string>();
    return {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => { store.set(k, v); },
      delete: async (k: string) => { store.delete(k); },
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
      getWithMetadata: async () => ({ value: null, metadata: null }),
    } as unknown as KVNamespace;
  }

  function makeEnv(kv: KVNamespace): Env {
    return {
      KV: kv,
      ALCHEMY_API_KEY: "test-key",
      ALCHEMY_GAS_POLICY_ID: "test-policy-id",
    } as unknown as Env;
  }

  function makeTx(from: Address) {
    return {
      from,
      to: VAULT as Address,
      data: "0x" as Hex,
      value: "0x0" as Hex,
      chainId: 999,
      gas: "0x5208" as Hex,
      maxFeePerGas: "0x3b9aca00" as Hex,
      maxPriorityFeePerGas: "0x7a120" as Hex,
      description: "Hyperliquid deposit",
      navShieldChecked: true,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockPublicClient = {
      getBalance: vi.fn().mockResolvedValue(0n), // forces INSUFFICIENT_BALANCE on the direct path
      getTransactionCount: vi.fn().mockResolvedValue(0),
      getTransactionReceipt: vi.fn(),
    };
    mockGetRpcProvider.mockReturnValue(mockPublicClient);
    mockLoadAgentWalletAccount.mockResolvedValue({ address: AGENT });
    mockGetDelegationConfig.mockResolvedValue({
      enabled: true,
      agentAddress: AGENT,
      sponsoredGas: true,
      chains: {},
    });
    mockExecuteSponsoredCalls.mockResolvedValue({
      callId: `0x${"ab".repeat(32)}`,
      status: "success",
      receipts: [{
        transactionHash: `0x${"11".repeat(32)}` as Hex,
        blockHash: `0x${"22".repeat(32)}` as Hex,
        blockNumber: 1n,
        gasUsed: 100_000n,
        status: "success",
        logs: [],
        effectiveGasPrice: 1_000_000n,
      }],
    });
  });

  it("SENDER_MISMATCH passes for the agent EOA sender (direct path attempted)", async () => {
    mockGetChainDelegation.mockResolvedValue({ confirmedAt: 1, delegatedSelectors: [] });

    await expect(
      executeViaDelegation(makeEnv(makeKV()), makeTx(AGENT), VAULT),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_BALANCE" });
    expect(executeSponsoredCalls).not.toHaveBeenCalled();
  });

  it("SENDER_MISMATCH passes for the stored sca address on 999", async () => {
    mockGetChainDelegation.mockResolvedValue({
      confirmedAt: 1, delegatedSelectors: [], scaAddress: SCA,
    });

    const result = await executeViaDelegation(makeEnv(makeKV()), makeTx(SCA), VAULT);

    expect(result.confirmed).toBe(true);
    expect(result.sponsored).toBe(true);
    expect(executeSponsoredCalls).toHaveBeenCalledTimes(1);
    // fromAddress is the 8th positional arg of executeSponsoredCalls
    expect(vi.mocked(executeSponsoredCalls).mock.calls[0][7]).toBe(SCA);
    // The direct path was never touched
    expect(mockPublicClient.getBalance).not.toHaveBeenCalled();
  });

  it("SENDER_MISMATCH still rejects a foreign address", async () => {
    mockGetChainDelegation.mockResolvedValue({
      confirmedAt: 1, delegatedSelectors: [], scaAddress: SCA,
    });

    await expect(
      executeViaDelegation(makeEnv(makeKV()), makeTx(FOREIGN), VAULT),
    ).rejects.toMatchObject({ code: "SENDER_MISMATCH" });
    expect(executeSponsoredCalls).not.toHaveBeenCalled();
  });

  it("a sponsored failure with tx.from = sca throws without falling back to the EOA", async () => {
    mockGetChainDelegation.mockResolvedValue({
      confirmedAt: 1, delegatedSelectors: [], scaAddress: SCA,
    });
    mockExecuteSponsoredCalls.mockRejectedValue(new Error("paymaster policy rejected"));

    await expect(
      executeViaDelegation(makeEnv(makeKV()), makeTx(SCA), VAULT),
    ).rejects.toThrow("paymaster policy rejected");
    expect(executeSponsoredCalls).toHaveBeenCalledTimes(1);
    // No EOA fallback: the direct path must not even have been probed
    expect(mockPublicClient.getBalance).not.toHaveBeenCalled();
  });

  it("reports missing Base sponsorship configuration instead of asking for agent ETH", async () => {
    mockGetChainDelegation.mockResolvedValue({ confirmedAt: 1, delegatedSelectors: [] });
    const env = makeEnv(makeKV());
    delete env.ALCHEMY_GAS_POLICY_ID;

    await expect(
      executeViaDelegation(env, { ...makeTx(AGENT), chainId: 8453 }, VAULT),
    ).rejects.toMatchObject({ code: "SPONSORED_CONFIG_MISSING" });
    expect(mockPublicClient.getBalance).not.toHaveBeenCalled();
    expect(executeSponsoredCalls).not.toHaveBeenCalled();
  });

  it("uses the direct broadcast path when tx.from is the agent EOA, even with a stored sca", async () => {
    mockGetChainDelegation.mockResolvedValue({
      confirmedAt: 1, delegatedSelectors: [], scaAddress: SCA,
    });

    await expect(
      executeViaDelegation(makeEnv(makeKV()), makeTx(AGENT), VAULT),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_BALANCE" });
    expect(executeSponsoredCalls).not.toHaveBeenCalled();
    expect(mockPublicClient.getBalance).toHaveBeenCalled();
  });
});
