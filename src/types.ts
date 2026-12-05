/** Shared type definitions */

import type { Address, Hex } from "viem";

// ── Execution modes ───────────────────────────────────────────────────
/**
 * How transactions are executed:
 * - "manual"    → Agent builds unsigned tx, operator signs in browser wallet (default)
 * - "delegated" → Agent wallet executes via EIP-7702 delegation after user confirms details
 */
export type ExecutionMode = "manual" | "delegated";

// ── Hono context variables (set by middleware, read by routes) ─────────
export type VerifiedOperatorAuth = {
  address: string;
  signature: string;
  timestamp: number;
  /**
   * True when the middleware authenticated this request via a session token
   * instead of a fresh signature. Routes must then use
   * verifyOperatorOwnership (no signature available) rather than
   * verifyOperatorAuth.
   */
  viaSession?: boolean;
};

export type AppVariables = {
  /** Set to true by x402 middleware when payment is verified */
  x402Paid?: boolean;
  /** Verified payment retained for deferred settlement after streaming. */
  x402Payment?: import("./middleware/x402.js").VerifiedInternalPayment;
  /** Set to true by operator-auth middleware when the operator signature is verified */
  operatorAuthVerified?: boolean;
  /**
   * When operatorAuthVerified is true, this carries the verified operator address
   * and the signature/timestamp that proved it. Routes that need vault ownership
   * must use these values to call verifyOperatorAuth for the request-specific
   * vaultAddress, rather than trusting the boolean flag alone.
   */
  operatorAuth?: VerifiedOperatorAuth;
};

// ── Environment bindings ──────────────────────────────────────────────
export interface Env {
  // Static assets binding (serves ./public directory; used to proxy / with custom headers)
  ASSETS: Fetcher;

  // KV namespace (stores per-user vault lists, delegation config, agent wallets)
  KV: KVNamespace;
  /** Atomic stored-operation confirmation/consume state. Optional in unit tests. */
  PENDING_OPERATIONS?: DurableObjectNamespace;
  /** Think conversation agents. Optional in unit tests that do not use chat. */
  RIGOBLOCK_AGENT?: DurableObjectNamespace;
  /** Atomic rolling 24-hour inference budget per operator. */
  INFERENCE_BUDGET?: DurableObjectNamespace;

  // Cloudflare AI binding (configured in wrangler.toml [ai]) — runs catalog models
  // (default: moonshotai/kimi-k3.1-pro-highspeed) directly through Cloudflare AI.
  AI?: Ai;

  /** Canonical application origin used for discovery links and provider Origin headers. */
  PUBLIC_ORIGIN?: string;

  // Secrets (wrangler secret put)
  OPENAI_API_KEY?: string;  // Optional fallback LLM provider
  UNISWAP_API_KEY: string;  // Uniswap Trading API key (developers.uniswap.org)
  ZEROX_API_KEY: string;    // 0x Swap API key (dashboard.0x.org)
  ALCHEMY_API_KEY: string;  // Alchemy RPC key (avoids public RPC rate limits)
  COINGECKO_API_KEY?: string; // Optional CoinGecko demo API key (Cloudflare Workers may need it)
  ALCHEMY_GAS_POLICY_ID?: string; // Alchemy Gas Manager policy ID (optional, enables sponsored gas)
  GAS_SPENDING_LIMIT_USD?: string; // Per-wallet daily gas sponsorship limit in USD (default: 5)
  TELEGRAM_BOT_TOKEN?: string;        // Telegram Bot API token (optional, enables Telegram control)
  TELEGRAM_BOT_USERNAME?: string;     // Bot username without @, used by Think Messengers
  TELEGRAM_WEBHOOK_SECRET?: string;   // Dedicated webhook secret (recommended). If absent, falls back to deriving from CDP_WALLET_SECRET.
  // Deployment environment marker. The ONLY value that enables the dev escape
  // hatches below is exactly "development". Unset (production default) means
  // every auth/payment check is enforced. Exists solely in local, gitignored
  // .dev.vars — it must NEVER be set on the Cloudflare dashboard.
  APP_ENV?: string;
  // Local-dev ONLY escape hatch: process Telegram webhook updates without verifying
  // the secret token. Active ONLY together with APP_ENV=development (enforced in
  // devMode.ts) — the flag alone does nothing, and setting it without APP_ENV=development
  // fails every request with a 500 until it is removed. Unverified updates allow
  // full impersonation of paired Telegram users, so this must never reach production.
  TELEGRAM_ALLOW_UNAUTHENTICATED_WEBHOOK?: string;
  // Local-dev ONLY escape hatch: allow paid endpoints through when x402 payment
  // cannot be verified (missing CDP creds / facilitator down). Same APP_ENV=development
  // gate as above; without it, paid endpoints fail closed with 503 instead of
  // being served for free.
  X402_RELAXED?: string;
  CDP_API_KEY_ID: string;             // Coinbase Developer Platform API key ID
  CDP_API_KEY_SECRET: string;  // Coinbase Developer Platform API key secret
  CDP_WALLET_SECRET: string;   // Coinbase Developer Platform wallet secret (agent wallet signing)

  // Lighter EVM devnet (chain 19529) — private devnet endpoints, never hardcode in source.
  // No Alchemy support: the RPC URL is used directly (no sponsored gas / 7702 / sca).
  // All Lighter Core state reads go through the READ_CORE precompile via this RPC;
  // tracked markets + decimals come from the pool's on-chain getLighterTrackedMarkets() view.
  LIGHTER_RPC_URL?: string;             // Private RPC endpoint for Lighter Devnet
  LIGHTER_DEVNET_BROWSER_URL?: string;  // Block explorer base URL (private for now)
  // Lighter Core REST API (private devnet URL — never hardcode, never document the value).
  LIGHTER_CORE_API_URL?: string;

  /**
   * Optional request-scoped cache for pre-swap NAV reads.
   * Routes create a fresh Map per request and pass it through processChat /
   * runTransactionFlow so the pre-NAV `updateUnitaryValue` read can be reused
   * across the calldata-build check and the broadcast check in a single
   * delegated+confirmed transaction.
   */
  requestCache?: Map<string, Promise<{ unitaryValue: bigint; totalValue: bigint; timestamp: bigint }>>;
}

// ── Telegram types ────────────────────────────────────────────────────

/** A Telegram-linked operator — stored in KV as `tg-user:{telegramUserId}` */
export interface TelegramUser {
  /** Telegram numeric user ID */
  telegramUserId: number;
  /** Telegram @username (for display) */
  username?: string;
  /** Linked Ethereum operator address (from web pairing) */
  operatorAddress: Address;
  /** Vaults the operator has paired */
  vaults: TelegramVaultLink[];
  /** Currently active vault index (into vaults[]) */
  activeVaultIndex: number;
  /** When this link was created (ms epoch) */
  pairedAt: number;
  /** Auth protocol version; pre-v3 pairings are rejected after the security upgrade. */
  authVersion?: number;
}

export interface TelegramVaultLink {
  address: Address;
  chainId: number;
  name: string;
  /** Operator address that paired this vault (supports multi-wallet per Telegram) */
  operatorAddress?: Address;
}

/** A pending pairing code — stored in KV as `tg-pair:{code}` with 5 min TTL */
export interface TelegramPairingCode {
  code: string;
  operatorAddress: Address;
  vaultAddress: Address;
  vaultName: string;
  chainId: number;
  createdAt: number;
}

/** Per-user Telegram conversation state — stored in KV as `tg-conv:{telegramUserId}` */
export interface TelegramConversation {
  messages: ChatMessage[];
  /** Vault address for this conversation */
  vaultAddress: Address;
  /** Chain ID */
  chainId: number;
  /** Last activity timestamp (for TTL cleanup) */
  lastActivity: number;
}

// ── Chat types ────────────────────────────────────────────────────────
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  /** Persistent Think conversation. Omit for an ephemeral request-scoped agent. */
  conversationId?: string;
  /** The vault address the operator is managing (from frontend) */
  vaultAddress: string;
  /** Chain ID the vault lives on (from frontend) */
  chainId: number;
  /** Operator's connected wallet address (from frontend) */
  operatorAddress?: string;
  /** EIP-191 signature proving wallet ownership */
  authSignature?: string;
  /** Timestamp used in the signed auth message (ms epoch) */
  authTimestamp?: number;
  /** Execution mode: "manual" (default) or "delegated" (agent wallet executes) */
  executionMode?: ExecutionMode;
  /** When true in delegated mode, confirms the agent should execute the pending tx */
  confirmExecution?: boolean;
  /**
   * References a server-side stored simulation produced by a previous `/api/chat`
   * call. Sending this back on the same `POST /api/chat` endpoint executes the
   * exact finalized transaction without re-running the LLM.
   */
  operationId?: string;
  /** When true, response is streamed as SSE events instead of a single JSON blob */
  stream?: boolean;
  /** User-provided AI API key (OpenRouter, Anthropic, or OpenAI) */
  aiApiKey?: string;
  /** AI model identifier (e.g. "anthropic/claude-sonnet-4" or "kimi-k3.1-pro-highspeed") */
  aiModel?: string;
  /** AI provider base URL (e.g. "https://openrouter.ai/api/v1") */
  aiBaseUrl?: string;
  /** Optional per-request context snippets (e.g. selected markdown excerpts) injected into runtime prompt */
  contextDocs?: string[];
  /**
   * Default slippage tolerance in basis points. Only integer values are honored and effective value is
   * clamped to [10, 500]. This per-request override is only applied when the operator is verified;
   * stored KV slippage is also only consulted for verified operators. Unverified callers always
   * receive the global default (100 bps = 1%).
   */
  slippageBps?: number;
  /** Optional rolling 24-hour inference spending limit in USDC. */
  inferenceDailyLimitUsd?: number;
}

export interface ToolCallResult {
  name: string;
  arguments: Record<string, unknown>;
  result?: string;
  error?: boolean;
  /** Quick-action suggestions shown as clickable chips */
  suggestions?: string[];
  /** Transaction metrics (NAV impact, oracle divergence) for frontend display */
  metadata?: Record<string, unknown>;
}

/**
 * Transaction draft produced by tool handlers.
 *
 * Handlers MUST NOT set gas limits or claim NAV-shield checks. A centralized
 * finalization step adds gas, runs the NAV shield, and returns a full
 * `UnsignedTransaction` before it is returned to the frontend or broadcast.
 */
export interface TransactionDraft {
  to: Address;
  data: Hex;
  value: string;       // hex-encoded wei
  chainId: number;
  description: string; // human-readable summary for the confirm modal
  /** When true, this tx MUST be signed by the operator wallet, not the agent.
   *  Used for delegation setup, pool deployment, pool funding — operations
   *  that cannot go through delegated execution. */
  operatorOnly?: boolean;
  /** Structured swap metadata for the frontend to display on confirmation */
  swapMeta?: {
    sellAmount: string;   // human-readable
    sellToken: string;    // symbol
    buyAmount: string;    // human-readable
    buyToken: string;     // symbol
    price: string;        // "1 ETH = 3000.12 USDC"
    dex: string;          // "0x Aggregator" | "Uniswap"
  };
  /** Per-transaction metrics (NAV impact, swap-shield divergence) for frontend display. */
  metrics?: Record<string, unknown>;
  /** Deterministic follow-up for multi-step operator flows: after this tx is
   *  confirmed, the frontend re-invokes the named tool with these arguments
   *  directly (no LLM roundtrip) and presents the returned transaction.
   *  Used by fund_pool's approve-then-mint step. */
  nextStep?: {
    toolName: string;
    arguments: Record<string, unknown>;
  };
}

/** An unsigned transaction returned to the frontend for operator signing.
 *  This type is produced by the preparation helper; it carries the executor,
 *  gas limit, EIP-1559 fees, and the NAV-shield marker. */
export interface UnsignedTransaction extends TransactionDraft {
  /** Executor address — operator EOA for manual/operatorOnly txs, agent wallet for delegated txs. */
  from: Address;
  gas: string;          // hex-encoded gas limit
  /** Pre-computed EIP-1559 max fee per gas (hex wei). Validated during
   *  preparation and reused at broadcast so the fee market is read exactly once. */
  maxFeePerGas: Hex;
  /** Pre-computed EIP-1559 max priority fee per gas (hex wei). Validated during
   *  preparation and reused at broadcast so the fee market is read exactly once. */
  maxPriorityFeePerGas: Hex;
  /** Internal marker: NAV shield pre-check already ran for this tx build path. */
  navShieldChecked?: boolean;
  /** Advisory warning produced when the NAV shield simulation shows the trade itself reverts. */
  revertWarning?: string;
}

export interface ChatResponse {
  reply: string;
  toolCalls?: ToolCallResult[];
  /** If the agent built a single transaction, the frontend should prompt signing */
  transaction?: UnsignedTransaction;
  /** If the agent built multiple transactions (multi-chain swap), all are included */
  transactions?: UnsignedTransaction[];
  /** If the agent switched chains, the frontend should update the selector */
  chainSwitch?: number;
  /** The DEX / API provider used in this response (e.g. "0x", "Uniswap") */
  dexProvider?: string;
  /** Quick-action suggestions shown as clickable chips */
  suggestions?: string[];
  /** In delegated mode: transaction was executed by agent wallet */
  executionResult?: ExecutionResult;
  /** In delegated mode with multiple txs: results for each */
  executionResults?: ExecutionResult[];
  /** Execution failed before broadcast; the displayed transaction can be signed manually. */
  fallbackToManual?: boolean;
  /**
   * Present when the response contains a finalized transaction that requires
   * user confirmation. The frontend must send this `operationId` to the
   * confirmation endpoint to execute the exact stored payload.
   */
  operationId?: string;
  /** Reasoning trace emitted by the model during processing */
  reasoning?: string;
  /** Ordered list of models that produced this output (for hallucination tracking) */
  modelsUsed?: string[];
  /** Model that authored the final natural-language output (or 'tooling' when output is tool-native) */
  finalModel?: string;
  /** Protocol-specific structured metadata (e.g. GMX positions) for frontend rendering */
  metadata?: Record<string, unknown>;
  /** Token usage across every LLM call in this request (drives x402 settlement on /api/chat) */
  usage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
}

// ── SSE Stream Events ─────────────────────────────────────────────────
/** Events emitted during SSE streaming of /api/chat responses */
export type StreamEvent =
  | { type: "status"; message: string }
  | { type: "reasoning"; content: string }
  | { type: "tool_call"; name: string; arguments: Record<string, unknown> }
  | { type: "tool_result"; name: string; result: string; error?: boolean; metadata?: Record<string, unknown> }
  | { type: "transaction"; transaction: UnsignedTransaction }
  | { type: "confirmation_required"; transactions: UnsignedTransaction[]; reply: string; operationId: string }
  | { type: "chain_switch"; chainId: number }
  | { type: "text"; content: string }
  | { type: "settlement"; amount: string }
  | { type: "done"; response: ChatResponse };

// ── Agent Wallet ──────────────────────────────────────────────────────
/** Stored agent wallet info (private key is encrypted in KV) */
export interface AgentWalletInfo {
  /** Agent wallet address (EOA) */
  address: Address;
  /** Vault address this agent wallet is associated with */
  vaultAddress: Address;
  /** Chain IDs where delegation has been set up */
  delegatedChains: number[];
  /** Timestamp of creation */
  createdAt: number;
}

// ── Delegation ────────────────────────────────────────────────────────
/**
 * Per-chain delegation state.
 *
 * The operator delegates specific vault function selectors to the agent wallet
 * by calling vault.updateDelegation(delegations) on-chain.
 * The vault checks its internal delegation mapping to authorize the agent.
 */
export interface ChainDelegation {
  /** Timestamp of when this chain's delegation was confirmed */
  confirmedAt: number;
  /** Function selectors the agent is delegated for on this chain */
  delegatedSelectors: Hex[];
  /** Transaction hash of the updateDelegation() call */
  delegateTxHash?: Hex;
  /** Per-chain override for sponsored gas. If undefined, falls back to DelegationConfig.sponsoredGas */
  sponsoredGas?: boolean;
  /**
   * HyperEVM (999) only: the deterministic sma-b smart-account address derived
   * from the agent EOA. It is the PRIMARY delegatee on 999 (sponsored path);
   * the agent EOA stays delegated as the direct-broadcast fallback.
   */
  scaAddress?: string;
}

/** Delegation configuration for a vault */
export interface DelegationConfig {
  /** Whether delegated execution is enabled globally */
  enabled: boolean;
  /** The agent wallet address that has delegation */
  agentAddress: Address;
  /** Operator address who granted delegation */
  operatorAddress: Address;
  /** Vault address (primary target) */
  vaultAddress: Address;
  /**
   * Whether to use gas-sponsored transactions via ERC-4337 bundler + paymaster.
   * When true (default), the agent wallet gas is paid by the Alchemy Gas Manager,
   * so the operator doesn't need to fund the agent wallet.
   * When false, the agent wallet pays gas directly (must be funded).
   * Requires ALCHEMY_GAS_POLICY_ID to be set in the environment.
   */
  sponsoredGas: boolean;
  /**
   * Per-chain delegation state — keys are stringified chain IDs.
   * Each chain must be set up independently (operator sends delegate() tx per chain).
   */
  chains: Record<string, ChainDelegation>;
}

/** Result of an agent-executed transaction (delegated mode) */
export interface ExecutionResult {
  /** On-chain EVM transaction hash. Undefined for pending sponsored transactions
   *  that have not yet been assigned an EVM hash by the bundler. */
  txHash?: Hex;
  /** Chain the tx was executed on */
  chainId: number;
  /** Whether the tx was confirmed successfully (receipt.status === "success") */
  confirmed: boolean;
  /** Whether the tx was mined but reverted on-chain */
  reverted?: boolean;
  /** Block number if confirmed or reverted */
  blockNumber?: number;
  /** Block explorer URL */
  explorerUrl?: string;
  // ── Enhanced receipt details ──
  /** Gas units consumed */
  gasUsed?: string;
  /** Effective gas price (wei) */
  effectiveGasPrice?: string;
  /** Total gas cost in ETH (human-readable) */
  gasCostEth?: string;
  /** Whether this tx was gas-sponsored */
  sponsored?: boolean;
  /** Raw bundler callId (may be 64 bytes). Used only for internal status polling. */
  callId?: Hex;
  /** Number of fee-bump resubmission attempts (0 = first try succeeded) */
  resubmitAttempts?: number;
  /** If sponsorship was attempted and failed, but the tx still succeeded via direct agent broadcast, the reason sponsorship failed. */
  sponsoredFallbackReason?: string;
}

// ── Request context (per-request, not env) ────────────────────────────
export interface RequestContext {
  vaultAddress: Address;
  chainId: number;
  operatorAddress?: Address;
  /** True only when operator auth signature has been verified on-chain */
  operatorVerified?: boolean;
  /** True when the request originates from the browser (same-origin). Used to
   * gate vault-transaction tools: browser callers without auth are blocked (sign in),
   * while x402 agents without auth are allowed in manual mode (Tier 1 AGENTS.md). */
  isBrowserRequest: boolean;
  /** Execution mode for this request */
  executionMode?: ExecutionMode;
  /** User-provided AI API key (overrides server OPENAI_API_KEY) */
  aiApiKey?: string;
  /** AI model identifier */
  aiModel?: string;
  /** AI provider base URL */
  aiBaseUrl?: string;
  /** Optional per-request context snippets injected into runtime prompt */
  contextDocs?: string[];
  /** Default slippage tolerance in basis points. Resolved from: request body → KV → 100; only integer values are honored and effective value is clamped to [10, 500]. */
  slippageBps?: number;
  /** Optional rolling 24-hour inference spending limit in USDC. */
  inferenceDailyLimitUsd?: number;
}

// ── Swap intent ───────────────────────────────────────────────────────
export interface SwapIntent {
  tokenIn: string; // symbol or address
  tokenOut: string; // symbol or address
  amountIn?: string; // human-readable amount to sell (EXACT_INPUT)
  amountOut?: string; // human-readable amount to buy (EXACT_OUTPUT)
  slippageBps?: number; // basis points, default 100 (1%)
}

// ── Vault info ────────────────────────────────────────────────────────
export interface VaultInfo {
  address: Address;
  name: string;
  symbol: string;
  owner: Address;
  totalSupply: string;
  /** Base token decimals for NAV formatting */
  decimals: number;
}
