/**
 * Tool definitions for LLM function calling.
 *
 * Phase 1: Agent builds unsigned transactions, operator signs from their wallet.
 * One-step flow: user asks → build_vault_swap → transaction modal immediately.
 */

/**
 * OpenAI-compatible tool definitions for function calling.
 *
 * TOOL_DEFINITIONS is the full catalog (used by /api/tools discovery and direct
 * tool invocation). AGENT_TOOL_DEFINITIONS is the subset exposed to the chat LLM.
 * Operator-scoped mutation tools (slippage, swap/NAV shield settings, private
 * strategy lists) are NOT given to the LLM so a prompt-injected agent cannot
 * change safety settings even inside a verified operator session.
 */
/** Fallback for unregistered future tools; every registered tool has a unique price. */
export const DEFAULT_TOOL_X402_PRICE = "$0.0025";
/** Dedicated stored-operation execution price, independent of preparation and inference. */
export const DELEGATED_EXECUTION_X402_PRICE = "$0.002706";

const SKILL_TOOL_X402_PRICES: Record<string, string> = {
  create_twap_order: "$0.002700",
  cancel_twap_order: "$0.002701",
  list_twap_orders: "$0.002702",
  create_nav_sync: "$0.002703",
  list_nav_syncs: "$0.002704",
  cancel_nav_sync: "$0.002705",
};

function microUsdcPrice(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const fraction = (micro % 1_000_000n).toString().padStart(6, "0");
  return `$${whole}.${fraction}`;
}

/** Fixed x402 price declared by the tool, or its unique catalog-assigned price. */
export function getToolX402Price(toolName: string): string {
  const index = TOOL_DEFINITIONS.findIndex((d) => d.function.name === toolName);
  if (index >= 0) {
    const explicit = (TOOL_DEFINITIONS[index].function as { x402Price?: string }).x402Price;
    // Catalog order is append-only for pricing stability: existing assignments
    // increase by one micro-USDC, never reshuffling older tools' identities.
    return explicit || microUsdcPrice(2500n + BigInt(index));
  }
  return SKILL_TOOL_X402_PRICES[toolName] || DEFAULT_TOOL_X402_PRICE;
}

export const TOOL_DEFINITIONS = [
  {
    type: "function" as const,
    function: {
      name: "get_swap_quote",
      x402Price: "$0.0020", // GET /api/quote
      description:
        "Get a price-only quote WITHOUT building a transaction. Use ONLY when the user explicitly asks for a price or quote without wanting to execute. " +
        "For actual conversions (swap/buy/sell/wrap/unwrap), use build_vault_swap instead.",
      parameters: {
        type: "object",
        properties: {
          tokenIn: {
            type: "string",
            description: "Token to sell — symbol (e.g., ETH, USDC) or address",
          },
          tokenOut: {
            type: "string",
            description: "Token to buy — symbol (e.g., ETH, USDC) or address",
          },
          amountIn: {
            type: "string",
            description: "Amount to sell (human-readable). Provide either amountIn (exact-input) or amountOut (exact-output).",
          },
          amountOut: {
            type: "string",
            description: "Amount to buy (human-readable). Provide either amountIn (exact-input) or amountOut (exact-output).",
          },
          dex: {
            type: "string",
            description:
              "DEX to use: '0x' (default aggregator, 150+ sources) or 'uniswap'. " +
              "If the user previously used a specific DEX in this conversation, keep using it. " +
              "When user says 'uniswap' → set dex='uniswap'. When user says '0x'/'zero x'/'zerox'/'aggregator' → set dex='0x'.",
          },
          chain: {
            type: "string",
            description:
              "Target chain name or ID (e.g., 'Arbitrum', 'Base', 'Unichain'). " +
              "Include this when the user mentions a chain. Auto-switches if different from current.",
          },
        },
        required: ["tokenIn", "tokenOut"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "build_vault_swap",
      description:
        "Build an unsigned token conversion transaction for the operator to sign. " +
        "Handles ALL token conversions: swap/buy/sell, wrap ETH→WETH, unwrap WETH→ETH. " +
        "Call this DIRECTLY — it fetches a quote and builds the transaction in one step. " +
        "The frontend shows a confirmation modal with the full quote details. " +
        "If the user mentions a target chain, include the chain parameter — do NOT call switch_chain separately.",
      parameters: {
        type: "object",
        properties: {
          tokenIn: {
            type: "string",
            description: "Token to sell — symbol (e.g., ETH, USDC) or address",
          },
          tokenOut: {
            type: "string",
            description: "Token to buy — symbol (e.g., ETH, USDC) or address",
          },
          amountIn: {
            type: "string",
            description: "Amount to sell (human-readable). Provide either amountIn (exact-input) or amountOut (exact-output).",
          },
          amountOut: {
            type: "string",
            description: "Amount to buy (human-readable). Provide either amountIn (exact-input) or amountOut (exact-output).",
          },
          dex: {
            type: "string",
            description:
              "DEX to use: '0x' (default aggregator, 150+ sources) or 'uniswap'. " +
              "If the user previously used a specific DEX in this conversation, keep using it. " +
              "When user says 'uniswap' → set dex='uniswap'. When user says '0x'/'zero x'/'zerox'/'aggregator' → set dex='0x'.",
          },
          chain: {
            type: "string",
            description:
              "Target chain name or ID (e.g., 'Arbitrum', 'Base', 'Unichain'). " +
              "Include this when the user mentions a chain. Auto-switches if different from current.",
          },
        },
        required: ["tokenIn", "tokenOut"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "verify_token",
      description:
        "Verify a token address or name against CoinGecko and register it for the current chain. " +
        "Use this when a previous swap or quote failed because a token symbol could not be resolved " +
        "or was ambiguous. The registry only stores mappings that CoinGecko confirms.",
      parameters: {
        type: "object",
        properties: {
          symbol: {
            type: "string",
            description: "Token symbol, e.g. LIT",
          },
          identifier: {
            type: "string",
            description: "Contract address (0x...) or exact token name as shown on CoinGecko",
          },
          chain: {
            type: "string",
            description: "Target chain name or ID. Only needed if different from the current chain.",
          },
        },
        required: ["symbol", "identifier"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_tool_menu",
      x402Price: "$0.0024", // GET /api/tools (catalog)
      description:
        "Return the menu of directly-invokable tools for a category (e.g. 'hyperliquid', 'lighter', 'gmx', 'swap', " +
        "'lp'/'uniswap', 'crosschain') as structured cards " +
        "listing only the required input fields. Use when the user asks what tools/operations are available " +
        "or wants to run a tool directly by filling a form instead of describing it in prose.",
      parameters: {
        type: "object",
        properties: {
          category: {
            type: "string",
            description: "Menu category, e.g. 'hyperliquid' or 'lighter'. Omit for the full list.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_vault_info",
      description: "Get vault name, symbol, owner, total supply.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_token_balance",
      description: "Check vault balance of a specific token.",
      parameters: {
        type: "object",
        properties: {
          token: {
            type: "string",
            description: "Token symbol or address",
          },
        },
        required: ["token", "tokenIn", "tokenOut"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "switch_chain",
      description:
        "Switch active chain. Call when user mentions a different chain, then proceed with their request.",
      parameters: {
        type: "object",
        properties: {
          chain: {
            type: "string",
            description: "Chain name or ID (Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain, Unichain, HyperEVM, Sepolia, Lighter Devnet)",
          },
        },
        required: ["chain"],
      },
    },
  },

  // ── GMX Perpetuals Tools ────────────────────────────────────────────

  {
    type: "function" as const,
    function: {
      name: "gmx_decrease_position",
      description:
        "Close (fully or partially) an existing GMX v2 perpetual position, or withdraw collateral from it. " +
        "Builds an unsigned createDecreaseOrder transaction. " +
        "To close fully, set sizeDeltaUsd to the full position size — all remaining collateral is returned automatically. " +
        "To partially close, set a smaller sizeDeltaUsd. " +
        "To withdraw collateral WITHOUT changing position size, set sizeDeltaUsd='0' and collateralDeltaAmount to the amount to withdraw.",
      parameters: {
        type: "object",
        properties: {
          market: {
            type: "string",
            description: "Market index token symbol (e.g., 'ETH', 'BTC')",
          },
          isLong: {
            type: "boolean",
            description: "true for long, false for short — must match the open position",
          },
          sizeDeltaUsd: {
            type: "string",
            description: "Absolute USD amount to decrease from the position (e.g. '5000' for $5,000), or a percentage like '50%'. Must be the DOLLAR VALUE to close, not a token amount, not a raw number, and not a literal percentage without the '%' sign. Use 'all' to close entirely. Set '0' to withdraw collateral only without changing position size.",
          },
          collateral: {
            type: "string",
            description: "Collateral token symbol used in the position (e.g., 'WETH', 'USDC'). Helps disambiguate when multiple positions exist for the same market and direction.",
          },
          collateralDeltaAmount: {
            type: "string",
            description: "Amount of collateral to explicitly withdraw (default: '0'). On a full close this is ignored — all collateral is returned automatically. Use this for partial closes or collateral-only withdrawals (sizeDeltaUsd='0').",
          },
          orderType: {
            type: "string",
            description: "Order type: 'market' (default), 'limit', or 'stop_loss'",
          },
          triggerPrice: {
            type: "string",
            description: "Trigger price in USD for limit/stop-loss orders",
          },
        },
        required: ["market", "isLong"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "gmx_increase_position",
      description:
        "Open a new GMX v2 perpetual position, increase the size of an existing position, or add collateral to it. " +
        "This is the single tool for all GMX position open/increase operations. " +
        "Modes: (1) notionalUsd + leverage → opens/increases size with required collateral, (2) notionalUsd without leverage → increases size while preserving current leverage ratio, (3) collateralAmount + leverage → adds collateral AND size, (4) collateralAmount with sizeDeltaUsd='0' → adds collateral ONLY, (5) sizeDeltaUsd without collateralAmount (or collateralAmount='0') → increases size WITHOUT adding collateral (leverage goes up).",
      parameters: {
        type: "object",
        properties: {
          market: {
            type: "string",
            description: "Market index token symbol (e.g., 'ETH', 'BTC', 'LIT')",
          },
          collateral: {
            type: "string",
            description: "Collateral token symbol (e.g., 'WETH', 'USDC'). Auto-resolved from existing position when omitted.",
          },
          collateralAmount: {
            type: "string",
            description: "Additional collateral amount in human-readable units (e.g., '200' USDC). Set to '0' or omit to increase size WITHOUT adding collateral (leverage will rise).",
          },
          notionalUsd: {
            type: "string",
            description: "Additional notional position size in USD (e.g., '1500'). When used with leverage, collateral = notionalUsd / leverage. Without leverage, current leverage is preserved. Preferred when user says 'increase by $1500'.",
          },
          sizeDeltaUsd: {
            type: "string",
            description: "Additional position size in USD. Set to '0' to add collateral ONLY without increasing position size. Omit collateralAmount to increase size without adding collateral.",
          },
          isLong: {
            type: "boolean",
            description: "true for long, false for short — must match the existing position",
          },
          leverage: {
            type: "string",
            description: "Desired leverage multiplier (e.g., '10' for 10x). If omitted when increasing size, current leverage is preserved. Ignored when sizeDeltaUsd='0' or collateralAmount='0'.",
          },
        },
        required: ["market", "isLong"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "gmx_get_positions",
      description:
        "Get all open GMX v2 perpetual positions and pending orders for the vault. " +
        "Returns a detailed dashboard with unrealized PnL, entry/mark prices, leverage, and funding costs. " +
        "Arbitrum only — auto-switches if needed.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "gmx_cancel_order",
      description:
        "Cancel a pending GMX v2 order. Recovers collateral and execution fees back to the vault. " +
        "Note: GMX enforces a 300-second delay before cancellation is allowed.",
      parameters: {
        type: "object",
        properties: {
          orderKey: {
            type: "string",
            description: "The order key (bytes32 hex) to cancel. Get this from gmx_get_positions.",
          },
        },
        required: ["orderKey"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "gmx_update_order",
      description:
        "Update a pending limit/stop-loss GMX v2 order. Only works for LimitIncrease, LimitDecrease, or StopLossDecrease orders.",
      parameters: {
        type: "object",
        properties: {
          orderKey: {
            type: "string",
            description: "The order key (bytes32 hex) to update",
          },
          sizeDeltaUsd: {
            type: "string",
            description: "New size delta in USD",
          },
          triggerPrice: {
            type: "string",
            description: "New trigger price in USD",
          },
          acceptablePrice: {
            type: "string",
            description: "New acceptable execution price in USD",
          },
        },
        required: ["orderKey", "sizeDeltaUsd", "triggerPrice", "acceptablePrice"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "gmx_claim_funding_fees",
      description:
        "Claim accumulated funding fees from GMX v2 positions. Tokens are sent to the vault.",
      parameters: {
        type: "object",
        properties: {
          markets: {
            type: "array",
            items: { type: "string" },
            description: "Array of GMX market addresses to claim from. Leave empty to auto-detect from open positions.",
          },
          tokens: {
            type: "array",
            items: { type: "string" },
            description: "Array of token addresses (one per market). Leave empty to auto-detect.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "gmx_get_markets",
      description:
        "List available GMX v2 perpetual markets on Arbitrum with current prices and symbols.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },

  // ── Hyperliquid Perpetuals Tools (HyperEVM only) ────────────────────

  {
    type: "function" as const,
    function: {
      name: "hyperliquid_get_positions",
      description:
        "Get the Hyperliquid account dashboard for the vault: total account value (Core perp + Core spot USDC, " +
        "read from HyperEVM precompiles), Core spot USDC balance, open perp positions (size, side, entry, mark, " +
        "liq price, declared leverage, unrealized PnL) and open orders. HyperEVM (999) only — auto-switches if needed.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "hyperliquid_get_markets",
      description:
        "List available Hyperliquid perp markets with current prices, asset indexes and max leverage.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "hyperliquid_get_fills",
      description:
        "Get the vault's recent Hyperliquid Core fills (executed trades: time, market, side, price, size, " +
        "open/close direction, realized PnL) and currently open orders. Use after executing an order to confirm " +
        "the actual fill, or to check whether an order filled, was cancelled, or expired. HyperEVM (999) only.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "hyperliquid_deposit",
      description:
        "Deposit (bridge) USDC from the vault on HyperEVM into its Hyperliquid Core perp account. " +
        "This also ACTIVATES the Core account if it doesn't exist yet. Amount is capped to the vault's USDC balance.",
      parameters: {
        type: "object",
        properties: {
          amount: {
            type: "string",
            description: "USDC amount in human units (e.g. '500')",
          },
        },
        required: ["amount"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "hyperliquid_limit_order",
      description:
        "Place a Hyperliquid perp order. This is the SINGLE tool for opening, increasing, decreasing, " +
        "or closing positions: use side without reduceOnly to open/increase, reduceOnly (or size='50%'/'all', " +
        "or close=true) to decrease/close. orderType='market' (or no price) fills immediately at best ask/bid " +
        "+1% as IOC. orderType='limit' (or a price) is a resting order — GTC by default, no expiry. Prices are " +
        "formatted to the market's valid tick automatically (official Hyperliquid tick rules). Hyperliquid uses cross margin — collateral is global " +
        "to the perp account, not pledged per position.",
      parameters: {
        type: "object",
        properties: {
          coin: {
            type: "string",
            description: "Market symbol (e.g. 'BTC', 'ETH', 'SOL')",
          },
          side: {
            type: "string",
            description: "'buy' or 'sell'. For reduce-only orders it defaults to the opposite of the open position.",
          },
          size: {
            type: "string",
            description: "Size in base-asset units (e.g. '0.15'), a percentage of the open position ('50%'), or 'all' to close fully.",
          },
          notionalUsd: {
            type: "string",
            description: "Order size in USD — converted to base units at the limit price. Alternative to size.",
          },
          orderType: {
            type: "string",
            description: "Explicit order type: 'market' (no price — fills immediately, bounded by 1% from the best ask/bid) or 'limit' (price required — resting order, GTC by default, no expiry). If omitted it is inferred: a price means limit, no price means market.",
          },
          price: {
            type: "string",
            description: "Limit price in USD — required for limit orders, forbidden for market orders. Automatically formatted to the market's valid tick (max 5 significant figures).",
          },
          reduceOnly: {
            type: "boolean",
            description: "true to only reduce/close an existing position (never opens a new one).",
          },
          close: {
            type: "boolean",
            description: "true to close the entire open position (implies reduce-only, full size).",
          },
          tif: {
            type: "string",
            description: "Time in force for explicit-price orders: 'gtc' (default — rests until filled or cancelled, NO expiry), 'ioc' (fill immediately or cancel), 'alo' (add liquidity only / post-only).",
          },
          cloid: {
            type: "string",
            description: "Optional client order id (uint128 hex/decimal). Auto-generated when omitted — quote it to cancel the order.",
          },
        },
        required: ["coin"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "hyperliquid_cancel_order",
      description:
        "Cancel an open Hyperliquid order by order id (oid) or client order id (cloid), both shown in " +
        "hyperliquid_get_positions. If neither is given and exactly one order is open on the market, it is cancelled.",
      parameters: {
        type: "object",
        properties: {
          coin: {
            type: "string",
            description: "Market symbol (e.g. 'BTC')",
          },
          orderId: {
            type: "number",
            description: "Order id (oid) from the positions report",
          },
          cloid: {
            type: "string",
            description: "Client order id (uint128) shown when the order was placed",
          },
        },
        required: ["coin"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "hyperliquid_usd_class_transfer",
      description:
        "Withdrawal STEP 1: move USDC from the Hyperliquid Core perp margin account to the Core spot account. " +
        "Always perp→spot (spot→perp is rejected by the adapter). Amount is capped to the withdrawable balance. " +
        "Follow up with hyperliquid_spot_send to bridge back to HyperEVM.",
      parameters: {
        type: "object",
        properties: {
          amount: {
            type: "string",
            description: "USDC amount in human units (e.g. '250')",
          },
        },
        required: ["amount"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "hyperliquid_spot_send",
      description:
        "Withdrawal STEP 2: bridge USDC from the Hyperliquid Core spot account back to the vault on HyperEVM. " +
        "Requires prior hyperliquid_usd_class_transfer. HyperCore charges each send's gas (~0.002 USDC) from the " +
        "remaining Core spot USDC, so the send is blocked unless it leaves ≥0.1 USDC on Core spot; a pool's first " +
        "successful send also deducts a one-time 1 USDC activation fee (leave ~1.1 USDC for that first send).",
      parameters: {
        type: "object",
        properties: {
          amount: {
            type: "string",
            description: "USDC amount in human units (e.g. '250')",
          },
        },
        required: ["amount"],
      },
    },
  },

  // ── Lighter Perpetuals Tools (Lighter EVM devnet, 19529, only) ─────

  {
    type: "function" as const,
    function: {
      name: "lighter_get_markets",
      description:
        "List Lighter Core perp markets readable for the vault: every market the pool has activity on " +
        "(tracked automatically — the first order on a market tracks it) plus the known devnet perp ids " +
        "0..3 (labeled ETH/BTC/SOL/DOGE per Lighter devnet docs). Returns market type, fees, minimum sizes " +
        "and index/mark prices, scaled with the decimals from the adapter's LighterConstants table. " +
        "Lighter Devnet (19529) only.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "lighter_get_positions",
      description:
        "Get the vault's Lighter Core account portfolio: Core account status, shared USDC collateral, and " +
        "per-market position (size, entry notional, unrealized PnL at mark, margin mode, allocated isolated " +
        "margin) with totals. Markets are tracked automatically — the first order on a market tracks it. " +
        "Positions are read from the Lighter Core state precompile — resting orders are NOT shown (only " +
        "order counts exist on-chain). Lighter Devnet (19529) only.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "lighter_get_orders",
      description:
        "Check the vault's open Lighter perp orders per market the pool has activity on (markets are tracked " +
        "automatically — the first order on a market tracks it). Lighter's on-chain reads expose order " +
        "COUNTS only (the position read's order counters) — individual order prices/sizes are not readable " +
        "on-chain. Market orders are IOC and never rest on the book; a limit order rests until filled, " +
        "expired or cancelled (cancel it by the client order index shown when it was placed). " +
        "Lighter Devnet (19529) only.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "lighter_deposit",
      description:
        "Deposit (bridge) USDC from the vault on Lighter Devnet into its Lighter Core perps margin. " +
        "The first deposit auto-creates the vault's Core master account (no separate activation). " +
        "Amount is capped to the vault's USDC balance. The executed transaction only means Core ACCEPTED " +
        "the request — check the outcome via lighter_get_request_status.",
      parameters: {
        type: "object",
        properties: {
          amount: {
            type: "string",
            description: "USDC amount, e.g. '500'",
          },
        },
        required: ["amount"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "lighter_withdraw",
      description:
        "Withdraw USDC from the vault's Lighter Core perps margin back to the pool on Lighter Devnet. " +
        "Reverts when the vault has no Core account (deposit first). The executed transaction only means " +
        "Core ACCEPTED the request — delivery lands in a later transaction; check via lighter_get_request_status.",
      parameters: {
        type: "object",
        properties: {
          amount: {
            type: "string",
            description: "USDC amount, e.g. '250'",
          },
        },
        required: ["amount"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "lighter_limit_order",
      description:
        "Place a resting Lighter perp limit order (GTT by default, expiry 24h, postOnly optional) to open, " +
        "increase, decrease (reduceOnly) or close a position. Markets are tracked automatically — the first " +
        "order on a market tracks it — and amounts/prices are validated against the adapter's LighterConstants " +
        "decimals (markets 0 ETH, 1 BTC, 2 SOL, 3 DOGE). " +
        "The executed transaction only means Core ACCEPTED the request — an accepted order is NOT a fill; " +
        "track the reqId with lighter_get_request_status.",
      parameters: {
        type: "object",
        properties: {
          market: {
            type: "string",
            description: "Market id or symbol: '0','1','2','3' or ETH, BTC, SOL, DOGE",
          },
          side: {
            type: "string",
            description: "'buy' or 'sell'",
          },
          size: {
            type: "string",
            description: "Size in ETH/BTC units, e.g. '0.5'",
          },
          price: {
            type: "string",
            description: "Limit price, e.g. '82000'",
          },
          postOnly: {
            type: "boolean",
            description: "true = maker-only (rests or is rejected)",
          },
          expiry: {
            type: "number",
            description: "Expiry, ms since epoch (default 24h, max 30d)",
          },
          reduceOnly: {
            type: "boolean",
            description: "true = reduce/close a position only",
          },
        },
        required: ["market", "side", "size", "price"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "lighter_market_order",
      description:
        "Place a Lighter perp market order: priced at the Core mark price ±1% bound, forced IOC " +
        "(fills immediately up to the bound or the order is cancelled). Markets are tracked automatically — " +
        "the first order on a market tracks it. The executed transaction only means Core ACCEPTED the request — " +
        "an accepted order is NOT a fill; track the reqId with lighter_get_request_status.",
      parameters: {
        type: "object",
        properties: {
          market: {
            type: "string",
            description: "Market id or symbol: '0','1','2','3' or ETH, BTC, SOL, DOGE",
          },
          side: {
            type: "string",
            description: "'buy' or 'sell'",
          },
          size: {
            type: "string",
            description: "Size in ETH/BTC units, e.g. '0.5'",
          },
          reduceOnly: {
            type: "boolean",
            description: "true = reduce/close a position only",
          },
        },
        required: ["market", "side", "size"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "lighter_cancel_order",
      description:
        "Cancel an open Lighter perp order by its order index (values below 2^48 are treated as a " +
        "clientOrderIndex — the clientOrderIndexHex shown when the order was placed). The executed " +
        "transaction only means Core ACCEPTED the request; check via lighter_get_request_status.",
      parameters: {
        type: "object",
        properties: {
          orderIndex: {
            type: "string",
            description: "Client order index from the order confirmation",
          },
        },
        required: ["orderIndex"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "lighter_cancel_all_orders",
      description:
        "Cancel ALL open Lighter perp orders of the vault's Core account. The executed transaction only " +
        "means Core ACCEPTED the request; check via lighter_get_request_status.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "lighter_get_request_status",
      description:
        "Check the status of a Lighter Core request by its reqId (emitted as OrderSent(reqId) / returned by " +
        "deposit/withdraw/order transactions): pending / success / failed (+ Core error code). Use it after any " +
        "executed Lighter transaction — a successful EVM transaction only means Core accepted the request. " +
        "Lighter Devnet (19529) only.",
      parameters: {
        type: "object",
        properties: {
          reqId: {
            type: "string",
            description: "Request id from the OrderSent event",
          },
        },
        required: ["reqId"],
      },
    },
  },

  // ── Delegation Management Tools ─────────────────────────────────────

  {
    type: "function" as const,
    function: {
      name: "setup_delegation",
      description:
        "Set up or update delegation so the agent wallet can execute trades on the vault without manual signing. " +
        "Creates an agent wallet (if needed) and returns an unsigned updateDelegation() transaction for the operator to sign. " +
        "If delegation already exists, this ADDS any missing selectors — no need to revoke first. " +
        "The operator must sign and broadcast this transaction to enable delegated execution.",
      parameters: {
        type: "object",
        properties: {
          chain: {
            type: "string",
            description: "Chain to set up delegation on (e.g., 'Arbitrum', 'Base'). Uses current chain if omitted.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "revoke_delegation",
      description:
        "Revoke the agent wallet's delegation on the vault. " +
        "Returns an unsigned revokeAllDelegations() transaction for the operator to sign. " +
        "After the operator sends this, the agent can no longer execute trades on the vault.",
      parameters: {
        type: "object",
        properties: {
          chain: {
            type: "string",
            description: "Chain to revoke delegation on. Uses current chain if omitted.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "check_delegation_status",
      description:
        "Check whether delegation is currently active for the agent on the vault, including on-chain verification. " +
        "Returns which selectors are delegated and which are not.",
      parameters: {
        type: "object",
        properties: {
          chain: {
            type: "string",
            description: "Chain to check. Uses current chain if omitted.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "check_pending_tx",
      description:
        "Check the status of the most recent pending or stuck sponsored/agent transaction for the vault. " +
        "Use this whenever the user asks about a pending, stuck, missing, or slow transaction, swap, or trade — " +
        "for example 'is my trade stuck?', 'what happened to my swap?', 'do I have a pending transaction?', " +
        "or 'did my transaction go through?'. Returns confirmed, reverted, or still-pending status along with " +
        "the transaction hash and explorer link when available.",
      parameters: {
        type: "object",
        properties: {
          chain: {
            type: "string",
            description: "Chain to check. Uses current chain if omitted.",
          },
        },
        required: [],
      },
    },
  },

  // ── Pool Deployment ─────────────────────────────────────────────────

  {
    type: "function" as const,
    function: {
      name: "deploy_smart_pool",
      x402Price: "$0.0026", // Deployment-specific fixed price (not the generic tool price)
      description:
        "Deploy a new Rigoblock smart pool via the RigoblockPoolProxyFactory. " +
        "Returns an unsigned createPool() transaction for the operator to sign. " +
        "After deployment, the operator can set the new pool address in the interface. " +
        "Default base tokens: ETH (address(0)) or USDC. User can also paste a custom token address. " +
        "On HyperEVM the base token is always USDC (Hyperliquid adapter requirement) — ask only for " +
        "name and symbol there; any other base token is rejected. " +
        "CRITICAL naming rules (PoolRegistry is strict): pass the pool name EXACTLY as the user typed " +
        "it — never change capitalization (4-31 chars, letters/numbers/spaces). The symbol is " +
        "automatically uppercased server-side (3-5 chars) — pass it as typed.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Pool name EXACTLY as the user typed it (case preserved, e.g. 'alcyoneus'). 4-31 chars, letters/numbers/spaces.",
          },
          symbol: {
            type: "string",
            description: "Pool symbol as typed — uppercased automatically server-side (e.g. 'alc' → 'ALC'). 3-5 chars.",
          },
          baseToken: {
            type: "string",
            description: "Base token symbol (ETH, USDC) or address. Default: ETH (address(0)).",
          },
          chain: {
            type: "string",
            description: "Chain to deploy on. Uses current chain if omitted.",
          },
        },
        required: ["name", "symbol"],
      },
    },
  },

  // ── Pool Funding (Mint) ─────────────────────────────────────────────

  {
    type: "function" as const,
    function: {
      name: "fund_pool",
      description:
        "Fund (mint into) the current Rigoblock smart pool by depositing the pool's base token. " +
        "Returns an unsigned mint() transaction (and approve() if base token is ERC-20). " +
        "The pool's base token and NAV are read on-chain automatically. " +
        "Applies 5% slippage protection on the minimum pool tokens received. " +
        "For ERC-20 base tokens, an approve transaction is built first. " +
        "For native ETH base tokens, the mint is sent with msg.value.",
      parameters: {
        type: "object",
        properties: {
          amount: {
            type: "string",
            description: "Amount of base token to deposit (human-readable, e.g., '1.5' ETH or '1000' USDC).",
          },
          recipient: {
            type: "string",
            description: "Address to receive pool tokens. Defaults to the operator's wallet address.",
          },
        },
        required: ["amount"],
      },
    },
  },

  // ── Pool Implementation Upgrade ─────────────────────────────────────

  {
    type: "function" as const,
    function: {
      name: "upgrade_pool",
      description:
        "Upgrade the current Rigoblock smart pool to the canonical implementation served by the " +
        "factory beacon (EUpgrade.upgradeImplementation, owner-signed). Use after a protocol release: " +
        "e.g. to pick up the Lighter adapter support, the pool MUST run implementation >= 4.6.0 or " +
        "adapter calls revert PoolVersionNotSupported. Previews current vs new implementation and " +
        "errors when already up to date. The pool's storage, NAV, and positions are preserved.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },

  // ── NAV Update (reconcile on-chain NAV) ───────────────────────────────

  {
    type: "function" as const,
    function: {
      name: "update_nav",
      description:
        "Update the current Rigoblock smart pool's on-chain NAV: calls updateUnitaryValue() " +
        "(owner-signed) to recompute and store the unitary value from current holdings. " +
        "Previews the exact unitary value the transaction will write, so the on-chain log can be " +
        "reconciled against the value shown in chat. Use when the user asks to refresh/update NAV, " +
        "update the unitary value, or reconcile the displayed NAV with the on-chain one.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },

  // ── Cross-chain (AIntents + Across Protocol) ────────────────────────

  {
    type: "function" as const,
    function: {
      name: "crosschain_transfer",
      description:
        "Build a cross-chain bridge transaction in ONE step. Call this DIRECTLY when the user wants " +
        "to bridge/transfer/move a specific amount of a token between named chains. Fetches the quote " +
        "and prepares the transaction in a single call — do NOT call get_crosschain_quote first. " +
        "Uses the Across Protocol via the AIntents adapter. " +
        "Supported tokens: USDC, USDT, WETH, WBTC (availability is validated per chain by the tool). " +
        "Chain/token support is enforced by the tool: pass the chains the user named and relay the " +
        "error it returns if a chain or token is unsupported — do NOT refuse routes on your own. " +
        "The transfer burns virtual supply on the source chain and mints via donate on the destination. " +
        "Requires the depositV3 selector to be delegated (same as other vault operations). " +
        "IMPORTANT: sourceChain defaults to the current chain if not specified, but ALWAYS include it " +
        "when the user mentions a source (e.g., 'bridge USDC from Base to Arbitrum'). " +
        "For WETH bridges: if the vault holds native ETH instead of WETH, set useNativeEth=true. " +
        "The vault will auto-wrap ETH→WETH via sourceNativeAmount in the depositV3 message. " +
        "No WETH balance is needed when useNativeEth=true — only native ETH balance.",
      parameters: {
        type: "object",
        properties: {
          sourceChain: {
            type: "string",
            description: "Source chain name or ID (e.g., 'Base', 'Arbitrum'). Defaults to current chain if omitted.",
          },
          destinationChain: {
            type: "string",
            description: "Destination chain name or ID (e.g., 'Arbitrum', 'Base', '42161').",
          },
          token: {
            type: "string",
            description: "Token to bridge — symbol (USDC, USDT, WETH, WBTC).",
          },
          amount: {
            type: "string",
            description: "Amount to bridge (human-readable, e.g., '1000' USDC or '0.5' WETH).",
          },
          useNativeEth: {
            type: "boolean",
            description: "If true AND token is WETH, the vault wraps native ETH→WETH automatically via sourceNativeAmount. " +
              "Use when the vault holds native ETH but not WETH. Default: false.",
          },
          shouldUnwrapOnDestination: {
            type: "boolean",
            description: "Controls destination token form for ETH/WETH bridges. " +
              "OMIT for same-token default (ETH→ETH, WETH→WETH). " +
              "Set false when user explicitly wants WETH on destination with ETH on source (e.g., 'bridge ETH to WETH'). " +
              "Set true when user explicitly wants ETH on destination with WETH on source (e.g., 'bridge WETH to ETH').",
          },
        },
        required: ["destinationChain", "token", "amount"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "crosschain_sync",
      description:
        "ONE-OFF cross-chain NAV synchronisation via Across Protocol. Use this for a single " +
        "sync operation, NOT for recurring automation (use create_nav_sync for scheduling). " +
        "The bridged tokens carry a sync message (opType=Sync) — the vault moves tokens to the " +
        "destination chain but does NOT burn/mint virtual supply; instead it propagates NAV state. " +
        "Use when the user says 'sync', 'NAV sync', or wants to move tokens cross-chain while " +
        "preserving supply and updating NAV. " +
        "Supports explicit amount/token OR deterministic equalization. " +
        "Supports WETH↔ETH forms via useNativeEth and shouldUnwrapOnDestination. " +
        "DETERMINISTIC EQUALIZATION (amount OMITTED): the tool simulates updateUnitaryValue() on both " +
        "chains to read live NAV, normalizes unitaryValue " +
        "accounting for decimal differences (e.g. USDT is 6-dec on Arbitrum but 18-dec on BSC), " +
        "applies a closed-form formula to find the exact bridge amount that equalizes NAV, and " +
        "simulates post-bridge NAV to verify convergence. " +
        "Direction, token, and amount are auto-determined. An optional token can be provided as " +
        "a preference. The LLM must NEVER guess an amount. " +
        "EXPLICIT AMOUNT (amount PROVIDED): bridges exactly the operator-specified amount. " +
        `Token is required in this mode.`,
      parameters: {
        type: "object",
        properties: {
          sourceChain: {
            type: "string",
            description: "Source chain name or ID. Defaults to current chain if omitted.",
          },
          destinationChain: {
            type: "string",
            description: "Destination chain name or ID (e.g., 'Arbitrum', 'BSC', 'Base').",
          },
          token: {
            type: "string",
            description: "Token to bridge for the sync message (USDC, USDT, WETH, WBTC). " +
              "REQUIRED when amount is provided. OPTIONAL when amount is omitted — used as the preferred token for deterministic equalization.",
          },
          amount: {
            type: "string",
            description: "Explicit amount to bridge (human-readable). Omit for deterministic NAV equalization; " +
              "if provided, token must also be provided.",
          },
          navToleranceBps: {
            type: "number",
            description:
              "On-chain NAV impact tolerance for the sync, in basis points (default: 100 = 1%, or the " +
              "operator's stored default set via Settings → Trading, /synctolerance, or set_default_sync_tolerance). " +
              "This is encoded into the depositV3 SourceMessageParams and checked by the AIntents contract on the SOURCE chain: " +
              "because a sync moves tokens out without burning virtual supply, the source-chain unit price drops, and the contract rejects the tx if the drop exceeds this tolerance. " +
              "Raise this (e.g. to 500-1000 bps = 5-10%) if the sync amount is large relative to vault NAV. " +
              "This is INDEPENDENT of the server-side NAV shield threshold controlled via /navshield or Settings → NAV Shield.",
          },
          useNativeEth: {
            type: "boolean",
            description:
              "If true AND token is WETH, the vault wraps native ETH→WETH automatically via sourceNativeAmount. " +
              "Use when the vault holds native ETH but not WETH. Default: false.",
          },
          shouldUnwrapOnDestination: {
            type: "boolean",
            description:
              "Controls destination token form for ETH/WETH syncs. OMIT for same-token default (ETH→ETH, WETH→WETH). " +
              "Set true when the user explicitly wants native ETH on destination with WETH on source (e.g. 'sync WETH to ETH'). " +
              "Set false when the user explicitly wants WETH on destination with ETH on source (e.g. 'sync ETH to WETH').",
          },
        },
        required: ["destinationChain"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_crosschain_quote",
      description:
        "Get a cross-chain bridge fee quote without executing. Shows the estimated output, fee percentage, " +
        "and estimated fill time. Use when the user asks 'how much to bridge?' or 'what's the bridge fee?'.",
      parameters: {
        type: "object",
        properties: {
          sourceChain: {
            type: "string",
            description: "Source chain name or ID. Defaults to current chain.",
          },
          destinationChain: {
            type: "string",
            description: "Destination chain name or ID.",
          },
          token: {
            type: "string",
            description: "Token to bridge (USDC, USDT, WETH, WBTC).",
          },
          amount: {
            type: "string",
            description: "Amount to bridge (human-readable).",
          },
        },
        required: ["destinationChain", "token", "amount"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_aggregated_nav",
      description:
        "Read the vault's NAV data and bridgeable token balances across ALL supported chains. " +
        "Returns per-chain NAV (unitary value, total value, base token), token balances, " +
        "delegation status, and aggregate totals. " +
        "Also checks which chains have agent delegation set up and which are missing. " +
        "Use this to give the operator a full cross-chain portfolio overview, " +
        "or before recommending rebalancing operations.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_rebalance_plan",
      description:
        "Analyse the vault's cross-chain positions and recommend the minimum set of bridge " +
        "operations needed to consolidate tokens to a target chain. " +
        "Reads NAV + balances on all chains, then computes one bridge per (source, token type). " +
        "Includes fee estimates for each operation and flags chains missing agent delegation. " +
        "If targetChain is omitted, auto-selects the chain with the most value.",
      parameters: {
        type: "object",
        properties: {
          targetChain: {
            type: "string",
            description: "Chain to consolidate everything to (e.g., 'Arbitrum', 'Base'). Auto-selected if omitted.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "list_strategies",
      description:
        "List active TWAP strategies for the current vault. " +
        "Returns order ID, side, tokens, total amount, progress, interval, and DEX.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  // ── Strategy Skills (TWAP, etc.) — injected from skill registry at runtime ──
  // See src/skills/ for tool definitions. Merged in getToolDefinitions().

  // ── Uniswap v4 LP Tools ──────────────────────────────────────────────
  {
    type: "function" as const,
    function: {
      name: "get_pool_info",
      description:
        "Look up full pool key details for a Uniswap v4 pool by its pool ID (bytes32 hash). " +
        "Returns fee, tickSpacing, hooks address, token addresses, current tick, and sqrtPriceX96. " +
        "Use this BEFORE add_liquidity when you only know the pool ID but not the full pool key. " +
        "The returned fee and tickSpacing are required parameters for add_liquidity.",
      parameters: {
        type: "object",
        properties: {
          poolId: {
            type: "string",
            description: "Optional pool ID (bytes32 keccak256 hash of the PoolKey). If omitted, returns every active pool owned by the vault — e.g., '0xb896675bfb20eed4b90d83f64cf137a860a99a86604f7fac201a822f2b4abc34'",
          },
          chain: {
            type: "string",
            description: "Chain name or ID (e.g., 'arbitrum', '42161')",
          },
        },
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "add_liquidity",
      description:
        "Add liquidity to a Uniswap v4 pool through the vault's modifyLiquidities adapter. " +
        "Creates a new LP position with the specified tokens, amounts, and tick range. " +
        "The vault must hold sufficient token balances. " +
        "Only ONE amount is required — if you provide amountA but not amountB (or vice versa), " +
        "the backend computes the optimal counterpart amount from the current pool price and tick range. " +
        "IMPORTANT: Uniswap v4 supports infinite fee tiers and custom tickSpacings — the fee and " +
        "tickSpacing must match the pool exactly or the transaction will fail. " +
        "CRITICAL: fee=0 does NOT auto-derive tickSpacing=32767; the default for fee=0 is tickSpacing=1. " +
        "Always provide tickSpacing explicitly for non-standard pools (e.g. oracle pools with tickSpacing=32767). " +
        "If the pool is not yet initialized, call initialize_pool first. " +
        "If you only know the pool ID, call get_pool_info first to discover the exact pool key.",
      parameters: {
        type: "object",
        properties: {
          tokenA: {
            type: "string",
            description: "First token — symbol (e.g., ETH, WBTC, USDC) or address",
          },
          tokenB: {
            type: "string",
            description: "Second token — symbol (e.g., USDT, USDC, WBTC) or address",
          },
          amountA: {
            type: "string",
            description:
              "Amount of tokenA to provide (human-readable, e.g., '1' for 1 ETH). " +
              "Optional — if omitted, computed automatically from amountB using the current pool price and tick range.",
          },
          amountB: {
            type: "string",
            description:
              "Amount of tokenB to provide (human-readable, e.g., '3300' for 3300 USDT). " +
              "Optional — if omitted, computed automatically from amountA using the current pool price and tick range.",
          },
          fee: {
            type: "number",
            description:
              "Pool fee in hundredths of a bip — REQUIRED, must match the pool exactly. " +
              "Common values: 100=0.01%, 500=0.05%, 3000=0.30%, 6000=0.60%, 10000=1%. " +
              "Uniswap v4 has infinite fee tiers; always verify with get_pool_info if unsure.",
          },
          tickSpacing: {
            type: "number",
            description:
              "Tick spacing for the pool — REQUIRED when fee does not map to a standard tier. " +
              "Auto-derived from fee if omitted: 100→1, 500→10, 3000→60, 6000→120, 10000→200. " +
              "WARNING: fee=0 defaults to tickSpacing=1, NOT 32767. " +
              "Oracle pools and full-range positions often use tickSpacing=32767 — pass it explicitly. " +
              "Use get_pool_info to retrieve the exact value for any pool.",
          },
          tickRange: {
            type: "string",
            description:
              "Tick range preset: 'full' (default, entire price range), 'wide' (±50%), " +
              "'narrow' (±5%), or exact 'tickLower,tickUpper' (e.g., '-887220,887220')",
          },
          chain: {
            type: "string",
            description: "Target chain name or ID (e.g., 'ethereum', 'base', '42161')",
          },
          hooks: {
            type: "string",
            description:
              "Hook contract address for the pool. Default: zero address (no hooks). " +
              "Get the exact value from get_pool_info — any mismatch means a different pool.",
          },
        },
        required: ["tokenA", "tokenB", "fee"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "initialize_pool",
      description:
        "Initialize a Uniswap v4 pool on the PoolManager. " +
        "ANYONE can initialize a pool — it does not require vault ownership. " +
        "Initialization sets the initial price (sqrtPriceX96) and creates the pool so liquidity can be added. " +
        "You must provide either (1) both token amounts, from which the initial price is computed, OR " +
        "(2) an explicit sqrtPriceX96 string. " +
        "After initialization, use add_liquidity to add liquidity through the vault. " +
        "This transaction targets the PoolManager directly (not the vault) and must be signed by the operator.",
      parameters: {
        type: "object",
        properties: {
          tokenA: {
            type: "string",
            description: "First token — symbol (e.g., ETH, WBTC, USDC) or address",
          },
          tokenB: {
            type: "string",
            description: "Second token — symbol (e.g., USDT, USDC, WBTC) or address",
          },
          fee: {
            type: "number",
            description:
              "Pool fee in hundredths of a bip — REQUIRED. " +
              "Common values: 0=0%, 100=0.01%, 500=0.05%, 3000=0.30%, 10000=1%.",
          },
          tickSpacing: {
            type: "number",
            description:
              "Tick spacing for the pool — REQUIRED for non-standard pools. " +
              "Auto-derived from fee if omitted: 100→1, 500→10, 3000→60, 6000→120, 10000→200. " +
              "WARNING: fee=0 defaults to tickSpacing=1, NOT 32767.",
          },
          hooks: {
            type: "string",
            description: "Hook contract address. Default: zero address (no hooks).",
          },
          sqrtPriceX96: {
            type: "string",
            description:
              "Explicit initial sqrtPriceX96 as a decimal string (Q64.96 fixed-point). " +
              "If omitted, amountA and amountB must be provided to compute the price automatically.",
          },
          amountA: {
            type: "string",
            description:
              "Amount of tokenA to use for price computation (human-readable). " +
              "Required if sqrtPriceX96 is omitted.",
          },
          amountB: {
            type: "string",
            description:
              "Amount of tokenB to use for price computation (human-readable). " +
              "Required if sqrtPriceX96 is omitted.",
          },
          chain: {
            type: "string",
            description: "Target chain name or ID (e.g., 'ethereum', 'base', '42161')",
          },
        },
        required: ["tokenA", "tokenB", "fee"],
        oneOf: [
          {
            description: "Provide an explicit initial sqrtPriceX96",
            required: ["sqrtPriceX96"],
          },
          {
            description: "Provide both token amounts to compute the initial price automatically",
            required: ["amountA", "amountB"],
          },
        ],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "remove_liquidity",
      description:
        "Remove liquidity from a Uniswap v4 LP position through the vault's modifyLiquidities adapter. " +
        "Requires the position's ERC-721 token ID and the liquidity amount to remove. " +
        "Does NOT burn the NFT by default — the position remains as a closed (0-liquidity) record. " +
        "Use collect_lp_fees to harvest any fees, then burn_position to permanently delete the NFT.",
      parameters: {
        type: "object",
        properties: {
          tokenA: {
            type: "string",
            description: "First token in the pair — symbol or address",
          },
          tokenB: {
            type: "string",
            description: "Second token in the pair — symbol or address",
          },
          tokenId: {
            type: "string",
            description: "The ERC-721 token ID of the LP position (from the PositionManager NFT)",
          },
          liquidityAmount: {
            type: "string",
            description: "Amount of liquidity units to remove. Optional — if omitted, the full position liquidity is fetched automatically.",
          },
          burn: {
            type: "boolean",
            description: "Whether to burn the NFT after removal (default: false). " +
              "Prefer calling burn_position separately after collecting fees.",
          },
          chain: {
            type: "string",
            description: "Target chain name or ID",
          },
        },
        required: ["tokenA", "tokenB", "tokenId"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_lp_positions",
      description:
        "List all active Uniswap v4 LP positions held by the vault on the current chain. " +
        "Returns token IDs, token pair, tick range, and liquidity for each position. " +
        "Use this to see existing positions before adding/removing liquidity or collecting fees.",
      parameters: {
        type: "object",
        properties: {
          chain: {
            type: "string",
            description: "Chain to check positions on. Uses current chain if omitted.",
          },
        },
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "collect_lp_fees",
      description:
        "Collect accrued trading fees from a Uniswap v4 LP position without removing liquidity. " +
        "Requires the position's token ID and the token pair (for settlement routing). " +
        "Use get_lp_positions first to find the token ID and pair details.",
      parameters: {
        type: "object",
        properties: {
          tokenId: {
            type: "string",
            description: "The ERC-721 token ID of the LP position",
          },
          tokenA: {
            type: "string",
            description: "First token in the pair — symbol or address",
          },
          tokenB: {
            type: "string",
            description: "Second token in the pair — symbol or address",
          },
          chain: {
            type: "string",
            description: "Target chain name or ID",
          },
        },
        required: ["tokenId", "tokenA", "tokenB"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "burn_position",
      description:
        "Permanently burn a Uniswap v4 LP position NFT after it has been FULLY emptied. " +
        "The position MUST have zero liquidity (use remove_liquidity first) AND zero uncollected fees " +
        "(use collect_lp_fees first). Burning permanently removes the tokenId from the PositionManager " +
        "and clears it from the vault's internal position array, reducing gas costs on future NAV calculations. " +
        "ONLY call this when the user EXPLICITLY asks to burn, delete, or clean up a closed position. " +
        "A position with zero liquidity can still be reused — do NOT auto-burn after remove_liquidity.",
      parameters: {
        type: "object",
        properties: {
          tokenId: {
            type: "string",
            description: "The ERC-721 token ID to burn (must have 0 liquidity and 0 uncollected fees)",
          },
          chain: {
            type: "string",
            description: "Target chain name or ID",
          },
        },
        required: ["tokenId"],
      },
    },
  },
  // ── GRG Staking Tools ────────────────────────────────────────────────
  {
    type: "function" as const,
    function: {
      name: "grg_stake",
      description:
        "Stake GRG tokens from the vault into the Rigoblock staking pool. " +
        "Staking earns operator rewards (30% minimum) and attracts third-party delegated stake for additional rewards. " +
        "The vault must hold sufficient GRG balance. Staking is on Ethereum mainnet only.",
      parameters: {
        type: "object",
        properties: {
          amount: {
            type: "string",
            description: "Amount of GRG to stake (human-readable, e.g., '1000' for 1000 GRG)",
          },
        },
        required: ["amount"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "grg_unstake",
      description:
        "Unstake GRG tokens from the staking pool back to the vault. " +
        "IMPORTANT: You must call grg_undelegate_stake first to move stake from DELEGATED to UNDELEGATED status. " +
        "Unstaking is only possible after undelegation and waiting for the current epoch to end. " +
        "Ethereum mainnet only.",
      parameters: {
        type: "object",
        properties: {
          amount: {
            type: "string",
            description: "Amount of GRG to unstake (human-readable)",
          },
        },
        required: ["amount"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "grg_undelegate_stake",
      description:
        "Undelegate staked GRG (move from DELEGATED to UNDELEGATED status). " +
        "This is a REQUIRED step before unstaking. After undelegation, wait for the epoch to end, " +
        "then call grg_unstake to withdraw the GRG. Ethereum mainnet only.",
      parameters: {
        type: "object",
        properties: {
          amount: {
            type: "string",
            description: "Amount of GRG to undelegate (human-readable, e.g., '1000')",
          },
        },
        required: ["amount"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "grg_end_epoch",
      description:
        "Finalize the current staking epoch on the Rigoblock staking proxy. " +
        "This is a PERMISSIONLESS call — anyone can trigger it. It distributes operator rewards. " +
        "NOTE: This targets the staking proxy contract directly (not the vault adapter), " +
        "so the operator must sign and send this transaction from their own wallet. " +
        "It CANNOT be executed via delegation. Ethereum mainnet only.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "grg_claim_rewards",
      description:
        "Claim accumulated delegator staking rewards for the vault. " +
        "Operator rewards are distributed automatically via endEpoch, but delegator rewards " +
        "must be claimed explicitly with this function. Ethereum mainnet only.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  // ── Selective Delegation Revocation ──────────────────────────────────
  {
    type: "function" as const,
    function: {
      name: "revoke_selectors",
      description:
        "Selectively revoke specific delegated function selectors for the agent on the vault. " +
        "Use check_delegation_status first to see which selectors are active. " +
        "Provide the selector hex values (e.g., '0x3593564c') to revoke.",
      parameters: {
        type: "object",
        properties: {
          selectors: {
            type: "array",
            items: { type: "string" },
            description: "Array of function selector hex strings to revoke (e.g., ['0x3593564c', '0x24856bc3'])",
          },
          chain: {
            type: "string",
            description: "Chain to revoke on. Uses current chain if omitted.",
          },
        },
        required: ["selectors"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "verify_bridge_arrival",
      description:
        "After a cross-chain bridge transaction, poll the destination chain to verify that the bridged tokens " +
        "have arrived in the vault. Checks every 3 seconds for up to 30 seconds. Use this AFTER a crosschain_transfer " +
        "is confirmed on the source chain, BEFORE proceeding with the next step (e.g., swap on destination). " +
        "This prevents race conditions where the next operation fails because bridge funds haven't arrived yet.",
      parameters: {
        type: "object",
        properties: {
          token: {
            type: "string",
            description: "Token to check for (e.g., 'USDT', 'USDC', 'WETH').",
          },
          chain: {
            type: "string",
            description: "Destination chain where funds should arrive (e.g., 'arbitrum', 'base').",
          },
          minAmount: {
            type: "string",
            description: "Minimum expected amount (human-readable). From the bridge quote's output amount.",
          },
        },
        required: ["token", "chain", "minAmount"],
      },
    },
  },

  // ── Trading Settings Tools ──────────────────────────────────────────

  {
    type: "function" as const,
    function: {
      name: "set_default_slippage",
      description:
        "Set the default slippage tolerance for all future swaps. " +
        "Accepts a percentage (e.g., '0.5%' for 0.5%), basis points with suffix (e.g., '50bps' for 0.5%), " +
        "or a plain number: integers in [10, 500] are treated as bps, decimals as percentages. " +
        "Valid range: 0.1% (10 bps) to 5% (500 bps). Persists until changed.",
      parameters: {
        type: "object",
        properties: {
          slippage: {
            type: "string",
            description:
              "Slippage value — use '%' suffix for percentage (e.g., '0.5%' for 0.5%, '2%' for 2%), " +
              "'bps' suffix for basis points (e.g., '50bps' for 0.5%), or a plain number: " +
              "integers 10–500 are treated as bps, other values as percentages.",
          },
        },
        required: ["slippage"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "set_default_sync_tolerance",
      description:
        "Set the default sync tolerance for NAV syncs with an explicit amount — the maximum allowed " +
        "source-chain unit-price drop per sync (default 1%). This is NOT the NAV shield (default 10%): " +
        "it only applies to crosschain_sync, while the NAV shield protects every trade. " +
        "Accepts a percentage (e.g., '3%' for 3%), basis points with suffix (e.g., '300bps'), " +
        "or a plain number: integers in [10, 10000] are treated as bps, decimals as percentages. " +
        "Valid range: 0.1% (10 bps) to 100% (10000 bps). Persists until changed.",
      parameters: {
        type: "object",
        properties: {
          tolerance: {
            type: "string",
            description:
              "Sync tolerance — use '%' suffix for percentage (e.g., '3%' for 3%), " +
              "'bps' suffix for basis points (e.g., '300bps' for 3%), or a plain number: " +
              "integers 10–10000 are treated as bps, other values as percentages.",
          },
        },
        required: ["tolerance"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "set_swap_shield_tolerance",
      description:
        "Temporarily raise the Swap Shield tolerance (max divergence from oracle) for 10 minutes. " +
        "Use when the operator knowingly accepts price impact (e.g., large trades in thin markets). " +
        "Provide a percentage like '30%' or '50'. The default is 5%; you can set up to 50%. " +
        "The shield automatically resets to 5% after 10 minutes.",
      parameters: {
        type: "object",
        properties: {
          tolerance: {
            type: "string",
            description: "Tolerance percentage, e.g. '30%' or '50' (up to 50%)",
          },
        },
        required: ["tolerance"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "enable_swap_shield",
      description:
        "Reset the Swap Shield tolerance to the default 5% immediately. " +
        "Use to cancel a previous tolerance override before the 10-minute timeout.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "set_nav_shield_threshold",
      description:
        "Temporarily set the NAV Shield maximum allowed loss threshold (1%–100%) for 10 minutes. " +
        "The default is 10%. Trades that would reduce the vault's unit price by more than " +
        "this threshold are blocked. The override auto-resets to the default after 10 minutes. " +
        "To disable the NAV shield entirely, use the web settings panel or Telegram /navshield; " +
        "it cannot be disabled through chat.",
      parameters: {
        type: "object",
        properties: {
          threshold: {
            type: "string",
            description: "Threshold percentage, e.g. '15%' or '15' (1%–100%)",
          },
        },
        required: ["threshold"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "enable_nav_shield",
      description:
        "Reset the NAV Shield threshold to the default 10% immediately. " +
        "Use to restore the factory default after a custom threshold was set.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "refresh_oracle_feed",
      x402Price: "$0.0023", // POST /api/oracle/refresh
      description:
        "Swap on the BackgeoOracle's dedicated Uniswap V4 oracle pool to refresh a stale TWAP price feed. " +
        "This is the ONLY tool that routes through the BackgeoOracle hook. " +
        "Use this tool whenever the user asks to: sync/refresh/update a price feed or TWAP, " +
        "fix oracle divergence, swap on the oracle pool / via BackgeoOracle, or anything similar. " +
        "Examples: 'sync grg price feed on polygon', 'refresh oracle for GRG', 'swap on BackgeoOracle', " +
        "'fix oracle divergence'. " +
        "The swap is ALWAYS exact-input on the V4 oracle pool (no external 0x/Uniswap API is used). " +
        "When a vault is connected, the vault path is used by default so the swap happens from the vault " +
        "and supports delegation / NAV shield. The EOA path (operator personal wallet) is used only when " +
        "explicitly requested or no vault is connected.\n\n" +
        "HOW TO SPECIFY THE SWAP:\n" +
        "The oracle pool is always NATIVE (POL/ETH/BNB) / ERC-20 (the 'token' argument). " +
        "Use tokenIn (what the trader pays) and tokenOut (what the trader receives). " +
        "One of tokenIn/tokenOut MUST be the native token, the other MUST be the ERC-20 'token'.\n\n" +
        "DECISION TREE:\n" +
        "1. The token the user wants to RECEIVE is tokenOut.\n" +
        "2. The other token in the pair is tokenIn (what they pay).\n" +
        "3. 'buy N X' / 'receive N X' → tokenOut=X, use amountOut=N.\n" +
        "4. 'sell N X' / 'pay N X' / 'spend N X' → tokenIn=X, use amount=N.\n\n" +
        "EXACT PHRASES FOR THE GRG/POL POOL ON POLYGON:\n" +
        "- 'buy 1 POL' / 'receive 1 POL' → receive POL, pay GRG → token='GRG', tokenIn='GRG', tokenOut='POL', amountOut='1'\n" +
        "- 'sell 1 POL' / 'pay 1 POL' / 'buy GRG with 1 POL' → pay POL, receive GRG → token='GRG', tokenIn='POL', tokenOut='GRG', amount='1'\n" +
        "- 'buy 1 GRG' / 'receive 1 GRG' → receive GRG, pay POL → token='GRG', tokenIn='POL', tokenOut='GRG', amountOut='1'\n" +
        "- 'sell 1 GRG' / 'pay 1 GRG' → pay GRG, receive POL → token='GRG', tokenIn='GRG', tokenOut='POL', amount='1'"
      ,
      parameters: {
        type: "object",
        properties: {
          token: {
            type: "string",
            description:
              "The ERC-20 token whose oracle feed is stale — symbol (e.g., 'GRG', 'USDC') or " +
              "contract address. The native token (ETH/POL/BNB) cannot be specified (it is always currency0).",
          },
          tokenIn: {
            type: "string",
            description:
              "Token the trader is paying into the swap. Must be either the chain's native token (POL/ETH/BNB) or the ERC-20 'token'. " +
              "Use this together with tokenOut to unambiguously specify direction."
          },
          tokenOut: {
            type: "string",
            description:
              "Token the trader is receiving from the swap. Must be either the chain's native token (POL/ETH/BNB) or the ERC-20 'token'. " +
              "Use this together with tokenIn to unambiguously specify direction."
          },
          amount: {
            type: "string",
            description:
              "Exact INPUT amount in tokenIn units. For tokenIn=native: native amount (e.g. '1' POL). " +
              "For tokenIn=ERC20: ERC-20 amount (e.g. '10' GRG). " +
              "Larger amounts move the oracle pool price more aggressively and converge TWAP faster. " +
              "Either amount or amountOut must be provided; there is no default."
          },
          amountOut: {
            type: "string",
            description:
              "Desired approximate OUTPUT amount in tokenOut units, used instead of amount when the user states what they want to RECEIVE. " +
              "If provided, the system estimates the required tokenIn amount using the vault's on-chain oracle. " +
              "The actual received amount may differ — the swap is exact-input with no on-chain min-out bound. " +
              "Requires an active vault session.",
          },
          viaVault: {
            type: "boolean",
            description:
              "If true, route the swap through the vault adapter instead of the operator's personal wallet. " +
              "The vault must have enough of the input token balance. When delegation is active, this enables " +
              "auto-execution with NAV shield protection. Default: true when a vault is connected, false otherwise.",
          },
          chain: {
            type: "string",
            description:
              "Target chain name or ID (e.g., 'Arbitrum', 'Base'). " +
              "Must match the chain where the oracle feed is stale.",
          },
        },
        required: ["token", "tokenIn", "tokenOut"],
      },
    },
  },
];

/** Tools that the LLM agent must never be allowed to invoke (operator-scoped mutations). */
const AGENT_EXCLUDED_TOOLS = new Set<string>([
  "set_default_slippage",
  "set_default_sync_tolerance",
  "set_swap_shield_tolerance",
  "enable_swap_shield",
  "set_nav_shield_threshold",
  "enable_nav_shield",
]);

/** LLM-facing tool definitions — excludes operator settings to prevent prompt-injection mutations. */
export const AGENT_TOOL_DEFINITIONS = TOOL_DEFINITIONS.filter(
  (t) => !AGENT_EXCLUDED_TOOLS.has(t.function.name),
);

/**
 * System prompt — kept concise for fast inference with Kimi (default) / gpt-5-mini (fallback).
 */
export const RUNTIME_CONTEXT_PACK = `
RIGOBLOCK OPERATOR CONTEXT PACK (derived from AGENTS.md and CLAUDE.md):
- This runtime does NOT have filesystem access to workspace markdown files. Treat this block as the authoritative distilled policy context for execution decisions.
- x402 payment is API access only; it is never authorization to operate a vault.
- Delegated execution is privileged and requires proven vault ownership plus active on-chain delegation.
- Manual mode is safe default: build unsigned transactions for operator review/signature.
- NAV shield (10% max loss) protects swaps and must never be bypassed.
- Never claim execution/broadcast/confirmation unless a tool result contains an on-chain hash/receipt.
- Never use generic custody disclaimers for vault queries. For balances, positions, NAV, or vault state, call tools and return real tool output.
- Never fabricate tool outputs, tx hashes, balances, position IDs, or status.
`;
