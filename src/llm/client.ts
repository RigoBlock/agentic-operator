import type {
  Env,
  ExecutionResult,
  RequestContext,
  SwapIntent,
  ToolCallResult,
  TransactionDraft,
} from "../types.js";
import {
  getStoredSlippage,
  DEFAULT_SLIPPAGE_BPS,
  MIN_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  DEFAULT_MAX_DIVERGENCE_PCT,
  MAX_TEMP_DIVERGENCE_PCT,
  checkSwapPrice,
} from "../services/swapShield.js";
import { TOOL_HANDLER_REGISTRY } from "./handlers/index.js";
import { getSwapShieldOverride } from "../services/shieldSettings.js";
import {
  resolveTokenAddress,
  SUPPORTED_CHAINS,
  TESTNET_CHAINS,
  sanitizeError,
  getNativeTokenSymbol,
} from "../config.js";
import { AuthError } from "../services/auth.js";
import { ExecutionError } from "../services/executionError.js";
import { decodeRevertData, getRevertDataFromError } from "../services/errorDecoder.js";
import { formatUnits, type Address } from "viem";

/**
 * Map hallucinated LLM tool names to the correct canonical tool name.
 * Models (especially smaller/quantized ones) sometimes call "swap" instead of
 * "build_vault_swap", "quote" instead of "get_swap_quote", etc.
 */
export const TOOL_NAME_ALIASES: Record<string, string> = {
  swap: "build_vault_swap",
  quote: "get_swap_quote",
  get_quote: "get_swap_quote",
  swap_tokens: "build_vault_swap",
  execute_swap: "build_vault_swap",
  trade: "build_vault_swap",
  build_lp_add: "add_liquidity",
  build_lp_remove: "remove_liquidity",
  init_pool: "initialize_pool",
  bridge_tokens: "crosschain_transfer",
  sync_tokens: "crosschain_sync",
  stake_grg: "grg_stake",
  equalize_nav: "crosschain_sync",
};

/**
 * True when request context includes a verified operator identity.
 * Use this for ALL operator-scoped KV reads/writes to avoid trusting
 * caller-supplied operatorAddress without auth.
 */
export function isVerifiedOperatorContext(
  ctx: RequestContext,
): ctx is RequestContext & { operatorAddress: Address; operatorVerified: true } {
  return !!ctx.operatorVerified && !!ctx.operatorAddress;
}

/**
 * Tools that require verified operator authentication.
 *
 * Keep this as the single source of truth instead of scattering checks in
 * individual tool handlers.
 *
 * Security note: settings tools are additionally excluded from AGENT_TOOL_DEFINITIONS
 * so the chat LLM cannot even propose them. A prompt-injected agent therefore has no
 * path to mutate slippage, swap-shield tolerance, or NAV-shield threshold.
 */
export const OPERATOR_VERIFIED_TOOLS = new Set<string>([
  // Operator-scoped KV mutations — safety settings must never be mutable by x402 agents
  "set_default_slippage",
  "set_default_sync_tolerance",
  "set_swap_shield_tolerance",
  "enable_swap_shield",
  "set_nav_shield_threshold",
  "enable_nav_shield",
  // Strategy visibility is operator-private
  "list_strategies",
  // NAV Sync: reads/writes operator-private KV configs
  "create_nav_sync",
  "list_nav_syncs",
  "cancel_nav_sync",
  // TWAP: operator-private schedules and autonomous delegated execution
  "create_twap_order",
  "cancel_twap_order",
  "list_twap_orders",
  // Delegation management: these trigger server-side mutations (CDP wallet creation,
  // KV writes) before the user signs — require ownership proof to prevent abuse.
  "setup_delegation",
  "revoke_delegation",
  "revoke_selectors",
]);

/**
 * Tools that produce vault transaction calldata.
 * For browser requests these require operatorVerified — a non-owner browser user
 * should sign in rather than wasting LLM inference generating calldata that will
 * always revert on-chain when signed by the wrong wallet.
 * For x402 agents (non-browser), these are allowed in manual (unsigned) mode —
 * that is the intended Tier 1 use case described in AGENTS.md.
 */
export const VAULT_TX_TOOLS = new Set<string>([
  "build_vault_swap",
  "add_liquidity",
  "remove_liquidity",
  "collect_lp_fees",
  "burn_position",
  "fund_pool",
  "crosschain_transfer",
  "crosschain_sync",
  "gmx_decrease_position",
  "gmx_increase_position",
  "gmx_cancel_order",
  "gmx_update_order",
  "gmx_claim_funding_fees",
  "hyperliquid_deposit",
  "hyperliquid_limit_order",
  "hyperliquid_cancel_order",
  "hyperliquid_usd_class_transfer",
  "hyperliquid_spot_send",
  "lighter_deposit",
  "lighter_withdraw",
  "lighter_limit_order",
  "lighter_market_order",
  "lighter_cancel_order",
  "lighter_cancel_all_orders",
  "grg_stake",
  "grg_undelegate_stake",
  "grg_unstake",
  "grg_end_epoch",
  "grg_claim_rewards",
]);

export function txActionLine(ctx: Pick<RequestContext, "executionMode">): string {
  return ctx.executionMode === "delegated" ? "" : "Sign with your wallet to execute.";
}

export interface ToolError {
  code: string;
  message: string;
  status: number;
}

export interface ToolResult {
  message: string;
  error?: ToolError;
  /** Transaction draft — handlers must NOT set gas or NAV-shield flags. */
  transaction?: TransactionDraft;
  chainSwitch?: number;
  /** Quick-action suggestions shown as clickable chips */
  suggestions?: string[];
  /** Protocol-specific structured metadata for frontend rendering */
  metadata?: Record<string, unknown>;
  /** In delegated mode: transaction was executed by agent wallet */
  executionResult?: ExecutionResult;
}


/**
 * Execute a single tool call. Returns a message and optionally an unsigned transaction.
 */

export async function executeToolCall(
  env: Env,
  ctx: RequestContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  // Resolve hallucinated tool names to canonical names
  const resolvedName = TOOL_NAME_ALIASES[name] || name;
  if (resolvedName !== name) {
  }

  // Centralized auth gate for operator-verified tools.
  // This avoids fragile per-tool checks and guarantees consistent behavior for
  // all execution paths (LLM tool calls + immediate/deferred fast-paths).
  if (OPERATOR_VERIFIED_TOOLS.has(resolvedName)) {
    if (!ctx.operatorAddress) {
      throw new AuthError("Wallet not connected. Connect your wallet first.", 401);
    }
    if (!ctx.operatorVerified) {
      throw new AuthError("Operator authentication required. Please verify your wallet first.", 403);
    }
  }

  // Gate vault-transaction tools for browser callers without auth.
  // x402 agents (isBrowserRequest=false) are allowed in manual mode — that is
  // the intended Tier 1 use case: they receive unsigned calldata and sign it
  // themselves with their own vault operator key.
  // Browser users without auth would get calldata that always reverts on-chain
  // (their connected wallet isn't the vault owner), wasting LLM inference.
  if (ctx.isBrowserRequest && !ctx.operatorVerified && VAULT_TX_TOOLS.has(resolvedName)) {
    if (!ctx.operatorAddress) {
      throw new AuthError("Wallet not connected. Connect your wallet to authenticate.", 401);
    }
    throw new AuthError(
      "Authentication required. Please sign in with your vault operator wallet to build transactions. " +
      "Click the wallet button and sign the authentication message.",
      403,
    );
  }

  const handler = TOOL_HANDLER_REGISTRY[resolvedName];
  if (!handler) {
    const { handleSkillToolCall } = await import("../skills/index.js");
    const skillResult = await handleSkillToolCall(resolvedName, args, env, ctx);
    if (skillResult) return skillResult as ToolResult;
    throw new Error(`Unknown tool: ${name}`);
  }
  return await handler(env, ctx, args, resolvedName);
}

export function toolErrorResult(error: unknown): ToolResult {
  const revertData = getRevertDataFromError(error);
  const decoded = revertData ? decodeRevertData(revertData) : null;
  const message = decoded || sanitizeError(error instanceof Error ? error.message : String(error));
  const code = error instanceof ExecutionError
    ? error.code
    : error instanceof AuthError ? "AUTH_ERROR" : "TOOL_EXECUTION_FAILED";
  const status = error instanceof AuthError
    ? error.status
    : error instanceof ExecutionError && error.code === "OPERATION_NOT_FOUND" ? 400 : 500;
  return { message, error: { code, message, status } };
}

export async function invokeToolCall(
  env: Env,
  ctx: RequestContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  try {
    return await executeToolCall(env, ctx, name, args);
  } catch (error) {
    return toolErrorResult(error);
  }
}

/** Resolve a chain name/shortName/ID to a supported chain entry. Throws if not found. */
export function resolveChainArg(chainArg: string): { id: number; name: string; shortName: string } {
  const allChains = [...SUPPORTED_CHAINS, ...TESTNET_CHAINS];
  const arg = chainArg.toLowerCase().trim();

  // Exact match first
  const exact = allChains.find(
    (c) =>
      c.name.toLowerCase() === arg ||
      c.shortName.toLowerCase() === arg ||
      c.id.toString() === arg,
  );
  if (exact) return exact;

  // Fuzzy match — tolerate typos (Levenshtein distance ≤ 2)
  let bestMatch: typeof allChains[0] | undefined;
  let bestDist = 3; // threshold: accept distance 0-2
  for (const c of allChains) {
    for (const candidate of [c.name.toLowerCase(), c.shortName.toLowerCase()]) {
      const d = levenshtein(arg, candidate);
      if (d < bestDist) {
        bestDist = d;
        bestMatch = c;
      }
    }
  }
  if (bestMatch) {
    return bestMatch;
  }

  throw new Error(
    `Unknown chain: ${chainArg}. Supported: ${allChains.map((c) => c.name).join(", ")}`,
  );
}

/**
 * Switch chain context if the user-specified chain differs from the current one.
 * Returns the new chainId when a switch happens, otherwise undefined.
 * Mutates `ctx.chainId` in place.
 */
export function switchChainIfNeeded(
  chainArg: unknown,
  ctx: RequestContext,
): number | undefined {
  if (!chainArg) return undefined;
  const match = resolveChainArg(String(chainArg).trim());
  if (match.id !== ctx.chainId) {
    ctx.chainId = match.id;
    return match.id;
  }
  return undefined;
}

/** Simple Levenshtein distance for short strings (chain names). */
export function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let curr = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      curr[j] = a[i - 1] === b[j - 1]
        ? prev[j - 1]
        : 1 + Math.min(prev[j - 1], prev[j], curr[j - 1]);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

/** Get a human-readable chain name from ID. */
export function resolveChainName(chainId: number): string {
  const allChains = [...SUPPORTED_CHAINS, ...TESTNET_CHAINS];
  return allChains.find((c) => c.id === chainId)?.name || `Chain ${chainId}`;
}

/**
 * Resolve slippage tolerance (bps) — priority:
 *   1. Per-request value from context (body.slippageBps)
 *   2. Stored operator preference in KV
 *   3. Default 100 bps (1%)
 *
 * SECURITY: Clamped to [MIN_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS].
 * The LLM CANNOT set slippage — only the operator via settings or chat tool.
 */
export async function resolveSlippage(env: Env, ctx: RequestContext): Promise<number> {
  // 1. Per-request override from body (ONLY for verified operators)
  // Unverified callers must not be able to weaken per-request safety controls.
  if (
    isVerifiedOperatorContext(ctx) &&
    ctx.slippageBps != null &&
    typeof ctx.slippageBps === "number" &&
    Number.isFinite(ctx.slippageBps) &&
    Number.isInteger(ctx.slippageBps)
  ) {
    const clamped = Math.max(MIN_SLIPPAGE_BPS, Math.min(MAX_SLIPPAGE_BPS, ctx.slippageBps));
    return clamped;
  }

  // 2. Stored operator preference (ONLY for verified operators)
  if (isVerifiedOperatorContext(ctx) && env.KV) {
    const stored = await getStoredSlippage(env.KV, ctx.operatorAddress);
    if (stored !== null) return stored;
  }

  // 3. Default
  return DEFAULT_SLIPPAGE_BPS;
}

/**
 * Run the Swap Shield oracle check. Compares DEX quote against on-chain oracle
 * and throws a descriptive error if the quote diverges too much.
 *
 * Called from both 0x and Uniswap flows in build_vault_swap.
 * Uses the operator's temporary tolerance override (if set) instead of the
 * default 5% threshold.
 */
/** Metrics returned by the Swap Shield check. */
export interface SwapShieldMetrics {
  oracleDeltaBps: number;
  divergencePct: string;
  priceFeedExists: boolean;
}

export async function runSwapShield(
  env: Env,
  ctx: RequestContext,
  intent: SwapIntent,
  sellAmountRaw: string,
  sellDecimals: number,
  buyAmountRaw: string,
  resolvedTokenIn?: Address,
  resolvedTokenOut?: Address,
): Promise<{ warning?: string; metrics?: SwapShieldMetrics }> {
  // Check temporary tolerance override
  let maxDivergencePct: number | undefined;
  if (isVerifiedOperatorContext(ctx)) {
    const tolerance = await getSwapShieldOverride(
      env,
      ctx.operatorAddress,
    );
    if (tolerance !== null) {
      maxDivergencePct = tolerance;
    }
  }

  // Use pre-resolved addresses from quote path when available.
  // Falling back to runtime resolution is kept for compatibility, but if it
  // fails we throw rather than silently skip the oracle check.
  let tokenInAddr: Address;
  let tokenOutAddr: Address;
  if (resolvedTokenIn && resolvedTokenOut) {
    tokenInAddr = resolvedTokenIn;
    tokenOutAddr = resolvedTokenOut;
  } else {
    try {
      tokenInAddr = await resolveTokenAddress(ctx.chainId, intent.tokenIn) as Address;
      tokenOutAddr = await resolveTokenAddress(ctx.chainId, intent.tokenOut) as Address;
    } catch (error) {
      throw new Error(
        `Swap Shield cannot run: token address resolution failed — ${sanitizeError(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }

  // Guard BigInt() so malformed DEX responses surface as clear errors rather
  // than the generic "Cannot convert X to a BigInt" SyntaxError.
  let sellRawBig: bigint;
  let buyRawBig: bigint;
  try {
    sellRawBig = BigInt(sellAmountRaw);
    buyRawBig = BigInt(buyAmountRaw);
  } catch {
    throw new Error(
      "Swap Shield cannot run: DEX quote returned a malformed amount (not a valid integer). " +
      "Please retry — if this persists, switch DEX (0x ↔ uniswap).",
    );
  }

  const result = await checkSwapPrice(
    ctx.chainId,
    tokenInAddr,
    tokenOutAddr,
    sellRawBig,
    buyRawBig,
    intent.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
    maxDivergencePct ?? DEFAULT_MAX_DIVERGENCE_PCT,
  );

  const metrics: SwapShieldMetrics = {
    oracleDeltaBps: result.deltaBps ?? 0,
    divergencePct: result.divergencePct ?? "0",
    priceFeedExists: result.priceFeedExists ?? false,
  };

  if (!result.allowed) {
    if (result.code === "INVALID_QUOTE") {
      throw new Error(result.reason || "Invalid swap quote received from DEX.");
    }

    throw new Error(result.reason || "Swap Shield blocked this trade.");
  }

  // Log non-blocking results and surface a warning to the caller so it can
  // be appended to the swap-ready message. process.emitWarning() is not
  // available in Cloudflare Workers — returning the string is the correct pattern.
  if (result.code === "NO_PRICE_FEED" || result.code === "ORACLE_ERROR") {
    const warning =
      `⚠️ Swap Shield: quote was not oracle-verified (${result.code}). ` +
      (result.reason ?? "Oracle check unavailable — proceeding without oracle protection.");
    console.warn(`[SwapShield] Non-blocking: ${warning}`);
    return { warning, metrics };
  }

  return { metrics };
}
