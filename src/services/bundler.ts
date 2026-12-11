/**
 * Alchemy Smart Wallet integration — gas-sponsored execution via EIP-7702.
 *
 * Implements the EXACT flow from the Alchemy SDK quickstart:
 *   https://www.alchemy.com/docs/wallets/smart-wallet-quickstart/sdk
 *
 * Steps:
 *   1. Create a LocalAccountSigner via privateKeyToAccountSigner(PRIVATE_KEY)
 *   2. Create a SmartWalletClient with alchemy() transport + infra chain
 *   3. client.prepareCalls()       — builds the UserOp, auto-detects 7702
 *   4. client.signPreparedCalls()  — signs 7702 auth + UserOp
 *   5. client.sendPreparedCalls()  — submits to bundler
 *   6. client.waitForCallsStatus() — polls until confirmed
 *
 * EIP-7702 delegation is AUTOMATIC when `from` is the signer address.
 * Gas sponsorship is via the client-level `policyId`, which the SDK merges
 * into BOTH wallet_prepareCalls and wallet_sendPreparedCalls. This matters for
 * Gas Sponsorship (Bundler Sponsored Operations) policies: prepare returns a
 * UserOp with all three gas fields zeroed (the bundler fills them under the
 * policy), so the send MUST also carry the policy or the bundler treats it as
 * an unsponsored UserOp and precheck rejects preVerificationGas = 0.
 */

import {
  type Address,
  type Hex,
  type Chain,
} from "viem";
import type { LocalAccount } from "viem/accounts";
import { LocalAccountSigner } from "@aa-sdk/core";
import { createSmartWalletClient } from "@account-kit/wallet-client";
import {
  alchemy,
  mainnet as alchemyMainnet,
  optimism as alchemyOptimism,
  polygon as alchemyPolygon,
  base as alchemyBase,
  arbitrum as alchemyArbitrum,
  bsc as alchemyBsc,
  sepolia as alchemySepolia,
  baseSepolia as alchemyBaseSepolia,
  unichainMainnet as alchemyUnichain,
  hyperliquid as alchemyHyperliquid,
} from "@account-kit/infra";
import { getRpcUrl } from "../config.js";
import { getEnv } from "./envContext.js";
import { getPublicOrigin } from "./publicOrigin.js";

// ── Alchemy Chain Map ────────────────────────────────────────────────

const ALCHEMY_CHAIN_MAP: Record<number, Chain> = {
  1: alchemyMainnet,
  10: alchemyOptimism,
  56: alchemyBsc,
  130: alchemyUnichain,
  137: alchemyPolygon,
  999: alchemyHyperliquid,
  8453: alchemyBase,
  42161: alchemyArbitrum,
  11155111: alchemySepolia,
  84532: alchemyBaseSepolia,
};

function getAlchemyChain(chainId: number): Chain {
  const chain = ALCHEMY_CHAIN_MAP[chainId];
  if (chain) return chain;
  throw new Error(
    `Chain ${chainId} is not supported for sponsored execution — ` +
    `no Alchemy chain definition available.`,
  );
}

/**
 * Per-chain timeout for `wallet_getCallsStatus` polling.
 * Fail fast and surface the callId so the caller can show a pending state
 * and poll in the background. This avoids burning the 3-minute Alchemy Policy
 * Expiry in a single synchronous request and lets Telegram/web fall back to
 * background polling quickly.
 */
const WAIT_FOR_CALLS_STATUS_TIMEOUT_MS: Record<number, number> = {
  1: 30_000,        // Ethereum mainnet
  11155111: 30_000, // Sepolia
  // L2s / sidechains — fail fast if status cannot be retrieved
  10: 15_000,       // Optimism
  56: 15_000,       // BNB Chain
  130: 15_000,      // Unichain
  137: 15_000,      // Polygon
  999: 15_000,      // HyperEVM
  8453: 15_000,     // Base
  42161: 15_000,    // Arbitrum
  84532: 15_000,    // Base Sepolia
};

/**
 * Per-chain polling interval for `wallet_getCallsStatus`.
 * Ethereum mainnet has ~12s blocks, so 4s polling is reasonable.
 * All other supported chains have sub-second or ~1-2s blocks, so poll every 1s.
 */
const WAIT_FOR_CALLS_STATUS_POLL_MS: Record<number, number> = {
  1: 4_000,         // Ethereum mainnet
  11155111: 4_000,  // Sepolia
  // L2s / sidechains
  10: 1_000,        // Optimism
  56: 1_000,        // BNB Chain
  130: 1_000,       // Unichain
  137: 1_000,       // Polygon
  999: 1_000,       // HyperEVM
  8453: 1_000,      // Base
  42161: 1_000,     // Arbitrum
  84532: 1_000,     // Base Sepolia
};

function getWaitForCallsStatusTimeout(chainId: number): number {
  return WAIT_FOR_CALLS_STATUS_TIMEOUT_MS[chainId] ?? 20_000;
}

function getWaitForCallsStatusPollInterval(chainId: number): number {
  return WAIT_FOR_CALLS_STATUS_POLL_MS[chainId] ?? 1_000;
}

// ── Types ────────────────────────────────────────────────────────────

export interface WalletCall {
  to: Address;
  value?: Hex;
  data?: Hex;
}

export interface SponsoredCallsResult {
  callId: string;
  /** Normalized UserOp hash (32 bytes). May differ from callId when the
   *  bundler returns a 64-byte bundle identifier. */
  userOpHash?: Hex;
  status: "success" | "failure" | "pending" | undefined;
  receipts?: Array<{
    transactionHash: Hex;
    blockHash: Hex;
    blockNumber: bigint;
    gasUsed: bigint;
    status: "success" | "reverted";
    logs: Array<{ address: Hex; data: Hex; topics: Hex[] }>;
  }>;
}

// ── Helpers ──────────────────────────────────────────────────────────

/**
 * Validate and normalize a callId returned by Alchemy's sendPreparedCalls.
 * Some Alchemy responses return a 64-byte identifier where only the last 32 bytes
 * are the actual UserOp hash. Other bundle formats, including the 69-byte callId,
 * are retained unchanged for status polling without inventing a UserOp hash.
 */
export function normalizeCallId(raw: unknown): { callId: string; userOpHash?: Hex; warnings: string[] } {
  const warnings: string[] = [];
  if (typeof raw !== "string") {
    warnings.push(`sendPreparedCalls returned non-string id: ${typeof raw}`);
    return { callId: String(raw), warnings };
  }
  const callId = raw.toLowerCase().startsWith("0x") ? raw.toLowerCase() : `0x${raw.toLowerCase()}`;
  const hexLen = callId.length - 2;
  if (!/^0x[0-9a-f]+$/.test(callId)) {
    warnings.push(`sendPreparedCalls returned non-hex id: ${raw.slice(0, 100)}`);
    return { callId, warnings };
  }
  if (hexLen !== 64 && hexLen !== 128 && hexLen !== 138) {
    warnings.push(`sendPreparedCalls returned unexpected callId length: ${hexLen} hex chars (expected 64, 128, or 138): ${callId.slice(0, 20)}…${callId.slice(-8)}`);
  }

  // Only the known 32-byte and 64-byte formats have a canonical UserOp hash.
  const userOpHash = hexLen === 64
    ? callId as Hex
    : hexLen === 128
      ? `0x${callId.slice(-64)}` as Hex
      : undefined;

  return { callId, userOpHash, warnings };
}

// ── Smart Account Activation ─────────────────────────────────────────

/**
 * Alchemy rejects wallet_prepareCalls when the signer's smart account has not
 * been created on that chain yet (e.g. HyperEVM, where the EIP-7702
 * authorization cannot be embedded in the UserOp):
 *   "EIP-7702 is not enabled on HyperEVM. You must call wallet_requestAccount
 *    to create a smart contract account address to use on this network."
 *
 * Walks the error cause chain because viem nests RPC error messages.
 */
function isSmartAccountNotCreatedError(err: unknown): boolean {
  let current: unknown = err;
  while (current) {
    if (
      current instanceof Error &&
      /EIP-7702 is not enabled|wallet_requestAccount/i.test(current.message)
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

// ── Execute Sponsored Calls ──────────────────────────────────────────

/**
 * Execute gas-sponsored calls via Alchemy Smart Wallet.
 *
 * Follows the exact SDK quickstart flow:
 *   1. Create signer via LocalAccountSigner
 *   2. Create client via createSmartWalletClient
 *   3. prepareCalls()        — build UserOp + detect 7702 delegation
 *      (`from` defaults to the signer address; pass `fromAddress` for the
 *      sma-b route where `from` is the derived smart-account address)
 *   4. signPreparedCalls()   — sign authorization + UserOp
 *   5. sendPreparedCalls()   — submit to bundler
 *      EIP-7702 mode (from == signer) fails fast on chains without Wallet-API
 *      7702 support (HyperEVM) with an actionable error.
 *   6. waitForCallsStatus()  — poll for confirmation
 */
export async function executeSponsoredCalls(
  agentAccount: LocalAccount,
  chainId: number,
  policyId: string,
  calls: WalletCall[],
  callGasLimit?: bigint,
  maxFeePerGas?: bigint,
  maxPriorityFeePerGas?: bigint,
  /**
   * sma-b (non-7702) route: when provided, `from` is this smart-account address
   * instead of the signer address. The agent EOA still signs (it owns the sma-b
   * account), but the UserOp sender is the sma-b address — required on chains
   * where Alchemy's Wallet API has no EIP-7702 mode (HyperEVM, chain 999).
   */
  fromAddress?: Address,
): Promise<SponsoredCallsResult> {
  try {
    // ── Step 1: Create signer (per SDK quickstart) ──
    const signer = new LocalAccountSigner(agentAccount);
    const signerAddress = await signer.getAddress();

    // ── Step 2: Create smart wallet client (per SDK quickstart) ──
    const alchemyChain = getAlchemyChain(chainId);
    // Use the SDK's default Alchemy transport: standard bundler/paymaster methods
    // go to the chain-specific endpoint, while the smart-wallet API methods
    // (wallet_prepareCalls, wallet_sendPreparedCalls, wallet_getCallsStatus)
    // are routed to the chain-agnostic api.g.alchemy.com endpoint. The latter
    // is required — those methods are not supported on chain-specific URLs.
    const alchemyKey = (getEnv()?.ALCHEMY_API_KEY ?? process.env.ALCHEMY_API_KEY)!;
    const transport = alchemy({
      apiKey: alchemyKey,
      fetchOptions: {
        headers: {
          Origin: getPublicOrigin(),
        },
      },
    });

    const client = createSmartWalletClient({
      transport,
      chain: alchemyChain,
      signer,
      // Client-level policy: merged into every request (prepare AND send).
      // Required for Gas Sponsorship (BSO) policies — see header comment.
      ...(policyId ? { policyId } : {}),
    });

    // ── Step 3: Prepare calls ──
    // The policy rides at client level (merged into prepare AND send).
    // Alchemy expects gas-parameter overrides as hex strings, not decimal strings.
    const capabilities: Record<string, unknown> = {};
    const gasOverrides: Record<string, string> = {};
    if (callGasLimit && callGasLimit > 0n) {
      gasOverrides.callGasLimit = `0x${callGasLimit.toString(16)}`;
    }
    if (maxFeePerGas && maxFeePerGas > 0n) {
      gasOverrides.maxFeePerGas = `0x${maxFeePerGas.toString(16)}`;
    }
    if (maxPriorityFeePerGas && maxPriorityFeePerGas > 0n) {
      gasOverrides.maxPriorityFeePerGas = `0x${maxPriorityFeePerGas.toString(16)}`;
    }
    if (Object.keys(gasOverrides).length > 0) {
      capabilities.gasParamsOverride = gasOverrides;
    }
    const prepareParams = {
      calls: calls.map(c => ({
        to: c.to,
        data: c.data || ("0x" as Hex),
        value: c.value || ("0x0" as Hex),
      })),
      from: fromAddress ?? signerAddress,
      capabilities,
    };
    const prepareSignSend = async () => {
      // ── Step 3: Prepare calls ──
      const preparedCalls = await client.prepareCalls(prepareParams);
      // ── Step 4: Sign the prepared calls ──
      const signedCalls = await client.signPreparedCalls(preparedCalls);
      // ── Step 5: Send the prepared calls ──
      return await client.sendPreparedCalls(signedCalls);
    };

    // Alchemy's Wallet API has no EIP-7702 mode on some chains (HyperEVM):
    // wallet_prepareCalls rejects with "EIP-7702 is not enabled…" and
    // wallet_requestAccount cannot put code on-chain there either (verified:
    // the account address is returned but no activation transaction ever
    // lands). There is nothing to retry — surface an actionable error instead
    // of hanging. Sponsored execution on such chains requires a native
    // ERC-4337 path (EntryPoint v0.6 + eip7702Auth), not the Wallet API.
    let sendResult: Awaited<ReturnType<typeof prepareSignSend>>;
    try {
      sendResult = await prepareSignSend();
    } catch (err) {
      if (isSmartAccountNotCreatedError(err)) {
        throw new Error(
          `Sponsored gas is not available on chain ${chainId} (Alchemy smart wallets ` +
          `do not support EIP-7702 mode on this network). Turn off "Sponsored gas" ` +
          `for this chain in Settings → Delegation so the agent pays gas from its own ` +
          `balance, or fund the agent wallet with the chain's native token.`,
        );
      }
      throw err;
    }

    const { callId, userOpHash, warnings } = normalizeCallId(sendResult.id);
    for (const warning of warnings) {
      console.warn(`[bundler] ${warning}`);
    }
    if (!callId || callId === "0x") {
      throw new Error("sendPreparedCalls did not return a call ID");
    }

    // ── Step 6: Wait for confirmation ──
    // Poll explicitly with a per-chain timeout (15s on L2s, 30s on mainnet).
    // This is long enough for fast chains while still failing fast enough to
    // surface the callId for background polling. If the status still cannot be
    // determined, return a pending result with the callId so the caller can
    // surface "submitted but not yet confirmed" instead of hanging forever.
    let statusResult;
    try {
      statusResult = await client.waitForCallsStatus({
        id: callId,
        pollingInterval: getWaitForCallsStatusPollInterval(chainId),
        timeout: getWaitForCallsStatusTimeout(chainId),
      });
    } catch (waitErr) {
      const isTimeout =
        (waitErr instanceof Error && waitErr.name === "WaitForCallsStatusTimeoutError") ||
        String(waitErr).includes("Timed out while waiting for call bundle");
      if (isTimeout) {
        console.warn(
          `[bundler] waitForCallsStatus timed out for chain ${chainId}, callId ${callId}. ` +
            "Returning pending result so the caller can surface the callId to the user.",
        );
        return {
          callId,
          userOpHash,
          status: "pending" as const,
          receipts: undefined,
        };
      }
      throw waitErr;
    }



    return {
      callId,
      userOpHash,
      status: statusResult.status,
      receipts: statusResult.receipts as SponsoredCallsResult["receipts"],
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errStack = err instanceof Error ? err.stack : undefined;
    // Log full error details for debugging bundler/paymaster failures
    const errDetails = (err as any)?.details || (err as any)?.cause?.message || "";
    const errCode = (err as any)?.code || (err as any)?.cause?.code || "";
    // Re-throw with the original error for the caller to handle
    throw err;
  }
}

/**
 * Query the status of a previously submitted sponsored call bundle.
 * Returns the EVM receipts if the bundle has landed on-chain, or a pending
 * status if it is still in the bundler mempool.
 *
 * This is used by the pending-transaction poller: when a sponsored tx times
 * out before `waitForCallsStatus()` can return a receipt, we only have the
 * callId (UserOp hash). Calling `wallet_getCallsStatus` lets us map that
 * callId to the actual EVM transaction hash once it lands.
 */
export async function getSponsoredCallsStatus(
  callId: string,
  chainId: number,
): Promise<SponsoredCallsResult> {
  // wallet_getCallsStatus is a chain-agnostic Wallet API method and is only
  // served from api.g.alchemy.com, not from chain-specific endpoints.
  const alchemyKey = (getEnv()?.ALCHEMY_API_KEY ?? process.env.ALCHEMY_API_KEY)!;
  const alchemyNetworkUrl = `https://api.g.alchemy.com/v2/${alchemyKey}`;

  const response = await fetch(alchemyNetworkUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: getPublicOrigin(),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "wallet_getCallsStatus",
      params: [callId],
    }),
  });

  if (!response.ok) {
    throw new Error(`wallet_getCallsStatus HTTP error: ${response.status}`);
  }

  const data = (await response.json()) as {
    result?: {
      id?: string;
      status?: "success" | "failure" | "pending";
      receipts?: Array<{
        transactionHash: Hex;
        blockHash: Hex;
        blockNumber: bigint;
        gasUsed: bigint;
        status: "success" | "reverted";
        logs: Array<{ address: Hex; data: Hex; topics: Hex[] }>;
      }>;
    };
    error?: { message?: string; code?: number };
  };

  if (data.error) {
    throw new Error(`wallet_getCallsStatus error: ${data.error.message || data.error.code}`);
  }

  const result = data.result;
  if (!result) {
    throw new Error("wallet_getCallsStatus returned empty result");
  }

  const rawId = result.id || callId;
  const { callId: normalizedCallId, userOpHash } = normalizeCallId(rawId);

  return {
    callId: normalizedCallId,
    userOpHash,
    status: result.status,
    receipts: result.receipts as SponsoredCallsResult["receipts"],
  };
}
