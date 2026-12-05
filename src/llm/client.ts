import type {
  Env,
  ExecutionResult,
  RequestContext,
  SwapIntent,
  ToolCallResult,
  TransactionDraft,
} from "../types.js";
import {
  getSwapShieldTolerance,
  getStoredSlippage,
  DEFAULT_SLIPPAGE_BPS,
  MIN_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  DEFAULT_MAX_DIVERGENCE_PCT,
  MAX_TEMP_DIVERGENCE_PCT,
  checkSwapPrice,
} from "../services/swapShield.js";
import { TOOL_HANDLER_REGISTRY } from "./handlers/index.js";
import {
  resolveTokenAddress,
  SUPPORTED_CHAINS,
  TESTNET_CHAINS,
  sanitizeError,
  getNativeTokenSymbol,
} from "../config.js";
import { AuthError } from "../services/auth.js";
import { formatUnits, type Address } from "viem";

const POOL_ERROR_SELECTORS: Record<string, string> = {
  "0xd99e07af": "OutputAmountTooLow — bridge relay fee is too high for this amount/route. Try a larger amount (e.g. ≥$5 USDC) or wait for a less congested window.",
  "0x7eb8a32f": "OutputAmountTooHigh — the bridge output exceeds what the solver can cover.",
  "0xf722177f": "InvalidQuoteTimestamp — the bridge quote expired before submission. Retry to get a fresh quote.",
  "0x0f6e887f": "EffectiveSupplyTooLow — a prior bridge left the source pool below minimum operating supply. The pool cannot send more assets until supply is replenished on that chain.",
  "0x162e92dd": "SameChainTransfer — the source and destination chain resolved to the same chain. This usually means the NAV equalization auto-corrected the direction incorrectly.",
  "0xec8f2f9a": "TransferFromRecipientNotSettler — the 0x Settler contract rejected this swap because the vault is not recognized as a valid recipient. This token pair may not be supported via 0x for vault swaps. Try using Uniswap instead (omit 'using 0x').",
  "0x3471741b": "NavImpactTooHigh — this operation would move too much value out of the vault in one transaction. For NAV sync, this happens on the SOURCE chain because tokens leave but virtual supply is not reduced, so the source-chain unit price drops. Try a smaller amount, pass a higher navToleranceBps on the sync, or use crosschain_transfer instead of sync.",
};

/**
 * Reject a promise after `ms` milliseconds so long-running external calls
 * (LLM APIs, DEX APIs, RPC) cannot stall the Worker until wall-time limits.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, context: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${context} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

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
  "create_twap_order",
  "cancel_twap_order",
]);

/**
 * Translate raw error messages into user-friendly language.
 * Preserves on-chain revert details (decoded from selectors) while hiding
 * RPC internals, stack traces, and API keys.
 */
/** True for tool errors the model cannot fix by re-planning — these are returned
 *  directly to the user instead of being fed back to the model, which tends to
 *  confabulate a plausible-looking reply (e.g. "ready for confirmation") that
 *  hides the failure. Route-impossible bridge errors belong here: no amount of
 *  re-planning makes WETH bridgeable to HyperEVM. */
export function isTerminalToolError(message: string): boolean {
  return (
    /Swap Shield blocked/i.test(message) ||
    /NAV.*shield.*blocked/i.test(message) ||
    /would revert on-chain/i.test(message) ||
    /execution reverted/i.test(message) ||
    /On-chain (?:revert|error)/i.test(message) ||
    /simulation failed/i.test(message) ||
    /not bridgeable/i.test(message) ||
    /no bridgeable token/i.test(message) ||
    /no matching .* token on destination/i.test(message)
  );
}

/** Human-facing labels for progress/status messages. Raw snake_case tool names
 *  must never be shown to users — display goes through this helper, which maps
 *  known tools to a friendly label and falls back to a spaced version of the name. */
const TOOL_LABEL_MAP: Record<string, string> = {
  crosschain_sync: "NAV sync",
  crosschain_transfer: "cross-chain transfer",
  get_crosschain_quote: "bridge quote",
  get_aggregated_nav: "aggregated NAV",
  get_rebalance_plan: "rebalance plan",
  get_swap_quote: "swap quote",
  build_vault_swap: "vault swap",
  switch_chain: "chain switch",
  get_tool_menu: "tool menu",
  gmx_get_positions: "GMX positions",
  gmx_get_markets: "GMX markets",
  gmx_increase_position: "GMX increase position",
  gmx_decrease_position: "GMX decrease position",
  hyperliquid_get_positions: "Hyperliquid positions",
  hyperliquid_get_markets: "Hyperliquid markets",
  hyperliquid_deposit: "Hyperliquid deposit",
  lighter_get_positions: "Lighter positions",
  lighter_get_markets: "Lighter markets",
  lighter_deposit: "Lighter deposit",
  lighter_withdraw: "Lighter withdrawal",
  lighter_limit_order: "Lighter limit order",
  lighter_market_order: "Lighter market order",
  get_vault_info: "vault info",
  check_delegation_status: "delegation status",
};

export function toolLabel(name: string): string {
  return TOOL_LABEL_MAP[name] ?? name.replace(/_/g, " ");
}

export function friendlyError(raw: string): string {
  // Pass through already-formatted rich error messages (multiline with context).  // These come from tool handlers (crosschain_sync, Swap Shield, etc.) that include proposed
  // action details, NAV data, options, and decoded revert reasons. Don't strip them.
  if (raw.includes('\n') && (raw.startsWith('❌') || raw.startsWith('⚠️') || raw.includes('Proposed action:'))) {
    return raw;
  }
  // Uniswap Trading API capacity error — usually triggered when GMX handler
  // tries to swap stablecoins to ETH to cover the GMX keeper execution fee.
  if (/3040|capacity.*exceeded/i.test(raw) && /uniswap/i.test(raw)) {
    return "Uniswap Trading API is temporarily at capacity (error 3040). " +
      "If this happened during a GMX trade, it means the vault doesn't have enough native ETH for the GMX keeper fee and the fallback ETH swap also failed. " +
      "Fix: send a small amount of ETH (≥0.005) directly to the vault, then retry.";
  }
  if (/3040|capacity.*exceeded/i.test(raw)) {
    return "A pricing API is temporarily at capacity (error 3040). Please retry in a few seconds.";
  }
  // Gas-sponsored execution failures
  if (/Invalid parameters.*RPC method/i.test(raw)) {
    return "Gas-sponsored execution failed due to an RPC configuration issue. Try again or contact support.";
  }
  // Effective supply too low — named error in message
  if (/EffectiveSupplyTooLow/i.test(raw)) {
    return POOL_ERROR_SELECTORS["0x0f6e887f"];
  }
  // Unknown tool — after aliasing, this means the tool genuinely doesn't exist
  const unknownTool = raw.match(/Unknown tool:\s*(\S+)/);
  if (unknownTool) {
    return `Tool "${unknownTool[1]}" is not available. Please try rephrasing your request.`;
  }
  // Pool not initialized
  if (/pool not initialized/i.test(raw) || /pool not found/i.test(raw) || /exact pool key/i.test(raw)) {
    return "Uniswap v4 pool not found with the given fee and tickSpacing on this chain. " +
      "Uniswap v4 supports infinite fee tiers — the fee and tickSpacing must match the pool exactly. " +
      "Call get_pool_info with the pool ID to discover the correct fee, tickSpacing, and hooks address.";
  }
  // Simulation failed
  if (/simulation failed/i.test(raw) || /would revert on-chain/i.test(raw)) {
    const onChainErr = raw.match(/On-chain error:\s*([^.]+)/i);
    if (onChainErr) return `Transaction would fail on-chain: ${onChainErr[1].trim()}.`;
    // Preserve the actual reason if present after "on-chain" or the first colon
    const detailMatch = raw.match(/(?:on-chain|revert[a-z-]*)[\s:,]+([A-Za-z].{20,})/i);
    if (detailMatch) return `Transaction simulation failed: ${detailMatch[1].trim().slice(0, 300)}`;
    return "Transaction simulation failed — it would revert on-chain. Check parameters and try again.";
  }
  // Decode known 4-byte pool/bridge error selectors from "execution reverted" messages.
  // These appear as 0x<8 hex chars> in the revert data — map them to human-readable errors.
  // NOTE: No word boundary (\b) after the 8 hex chars — revert data always has more hex following.
  if (/execution reverted/i.test(raw)) {
    const selMatch = raw.match(/0x([0-9a-fA-F]{8})/);
    if (selMatch) {
      const sel = `0x${selMatch[1].toLowerCase()}`;
      if (POOL_ERROR_SELECTORS[sel]) return `On-chain revert: ${POOL_ERROR_SELECTORS[sel]}`;
    }
    // No decoded selector — show the full raw message (truncated at 300 chars).
    // Truncating at 150 was hiding critical revert context.
    return raw.length <= 300 ? raw : raw.slice(0, 300) + "…";
  }
  // Keep it if already short
  if (raw.length < 200) return raw;
  // Truncate long errors (increased from 150 to preserve more context)
  return raw.slice(0, 200).replace(/\s+\S*$/, "") + "…";
}


const UNBACKED_EXECUTION_REPLY = "I couldn't prepare the requested transaction, so nothing was executed. Please repeat the request and I'll prepare it for confirmation.";

export function hasExecutionClaim(text: string): boolean {
  return (
    /\bI(?:'ve| have)?\s+(?:successfully\s+)?(?:executed|submitted|broadcast(?:ed)?|confirmed)\b/i.test(text) ||
    /\b(?:transaction|trade|swap|order|bridge|transfer)\b.{0,60}\b(?:executed|submitted|broadcast(?:ed)?|confirmed)\b/i.test(text) ||
    /\b(?:executed|submitted|broadcast(?:ed)?|confirmed)\b.{0,60}\b(?:transaction|trade|swap|order|bridge|transfer)\b/i.test(text) ||
    /\bexecution (?:is )?complete\b/i.test(text)
  );
}

export function guardUnbackedExecutionReply(text: string): string {
  return hasExecutionClaim(text) ? UNBACKED_EXECUTION_REPLY : text;
}


export function txActionLine(ctx: Pick<RequestContext, "executionMode">): string {
  return ctx.executionMode === "delegated"
    ? ""
    : "Sign with your wallet to execute.";
}

export interface ToolResult {
  message: string;
  /** Transaction draft — handlers must NOT set gas or NAV-shield flags. */
  transaction?: TransactionDraft;
  chainSwitch?: number;
  /** Quick-action suggestions shown as clickable chips */
  suggestions?: string[];
  /** When true, the message is a complete report — skip the follow-up LLM call */
  selfContained?: boolean;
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
  if (isVerifiedOperatorContext(ctx) && env.KV) {
    const tolerance = await getSwapShieldTolerance(
      env.KV,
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

    // Build a context-specific error with guidance
    const sellSymbol = intent.tokenIn;
    const buySymbol = intent.tokenOut;
    const sellAmt = intent.amountIn || formatUnits(sellRawBig, sellDecimals);
    const divergence = parseFloat(result.divergencePct);
    const isFavorable = Number.isFinite(divergence) && divergence < 0;
    // Display the absolute magnitude with an explicit direction word to avoid
    // awkward phrasings like "diverges -20.00%" in the favorable case.
    const magnitudePct = Number.isFinite(divergence)
      ? Math.abs(divergence).toFixed(2)
      : result.divergencePct;
    const directionClause = isFavorable
      ? `is ${magnitudePct}% better than the on-chain oracle price`
      : `is ${magnitudePct}% worse than the on-chain oracle price`;
    const normalizedMaxDiv = maxDivergencePct ?? DEFAULT_MAX_DIVERGENCE_PCT;
    const thresholdText = `${normalizedMaxDiv}% tolerance`;
    const divergenceAbs = Number.isFinite(divergence) ? Math.abs(divergence) : 0;
    const suggestedTolerance = Math.min(
      MAX_TEMP_DIVERGENCE_PCT,
      Math.max(1, Math.ceil(divergenceAbs)),
    );
    const raiseToleranceLine = `raise it to ${suggestedTolerance}% (Settings → Swap Shield, or Telegram /swapshield)`;
    const explanation = isFavorable
      ? `This can indicate a stale oracle or a manipulated routing path producing an implausibly favorable quote.`
      : `This usually indicates significant price impact from the trade size.`;
    const toleranceShieldOption = isVerifiedOperatorContext(ctx)
      ? `3. **Raise tolerance** — ${raiseToleranceLine} to temporarily allow more divergence for 10 minutes (max ${MAX_TEMP_DIVERGENCE_PCT}%). ` +
        (isFavorable
          ? `Use with caution — you accept oracle/route integrity risk.\n`
          : `Use with caution — you accept full price impact risk.\n`)
      : `3. **Raise tolerance** — requires operator authentication; sign in as the vault owner first, ` +
        `then ${raiseToleranceLine} (max ${MAX_TEMP_DIVERGENCE_PCT}%).\n`;
    const refreshOracleOption = isFavorable
      ? `4. **Refresh oracle feed** — say "refresh oracle feed for ${sellSymbol} with 0.001 ETH" (or any exact amount) to ` +
        `swap on the BackgeoOracle pool from your operator wallet, creating a ` +
        `new price observation. The TWAP will converge toward market price over ~5 minutes.\n`
      : "";
    const options = isFavorable
      ? `Options:\n` +
        `1. **Retry later** — wait for pricing to normalize and request a fresh quote\n` +
        `2. **Verify route** — compare venues or try a different swap path\n` +
        toleranceShieldOption +
        refreshOracleOption
      : `Options:\n` +
        `1. **Split with TWAP** — create a TWAP order to execute ${sellAmt} ${sellSymbol} → ${buySymbol} ` +
        `in smaller slices over time, reducing price impact\n` +
        `2. **Reduce amount** — try a smaller trade\n` +
        toleranceShieldOption;
    throw new Error(
      `⚠️ Swap Shield blocked this trade.\n\n` +
      `The DEX quote ${directionClause}, ` +
      `exceeding the ${thresholdText}.\n\n` +
      `${explanation}\n\n` +
      `${options}`,
    );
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
