# Agentic Operator — Rigoblock Vault Trading Agent

A Cloudflare Worker that gives AI agents and human operators safe access to DeFi trading on [Rigoblock](https://rigoblock.com) smart pool vaults. Deployed at `trader.rigoblock.com`.

Three access interfaces: **Web chat**, **Telegram bot**, and **x402-gated API** for external AI agents.

## Architecture

```
Interfaces                        Cloudflare Worker                       On-Chain
───────────                       ─────────────────                       ────────
Browser (Chat UI)  ──┐
Telegram Bot      ───┤            ┌───────────────────────────┐
                     ├──►  POST   │  Hono App                 │          Rigoblock Vault
External AI Agent ───┘   /api/… │  ├── x402 Payment Gate     │           (Smart Pool)
  (x402 payer)                    │  ├── Operator Auth (EIP-191)│             │
                                  │  ├── Cloudflare AI (DeepSeek V4.1 Flash) │          │
                                  │  │   ├── get_swap_quote    │             │
                                  │  │   ├── build_vault_swap  │             │
                                  │  │   ├── get_positions     │             │
                                  │  │   └── … (55+ tools)     │             │
                                  │  ├── 0x Aggregator (default)│             │
                                  │  ├── Uniswap Trading API   │───execute()─►│
                                  │  ├── GMX V2 (Arbitrum)     │             │
                                  │  ├── Hyperliquid (HyperEVM)│             │
                                  │  ├── Across Protocol (bridge)│            │
                                  │  ├── NAV Shield (10% max)  │             │
                                  │  └── Agent Wallet (CDP)    │             │
                                  └───────────────────────────┘
```

### Think agent runtime

Chat and Telegram use Cloudflare Think rather than a custom LLM loop in one
Worker. Each named `RigoblockAgent` Durable Object owns one conversation,
including its messages, branches, memory, compaction, tool state, recovery, and
scheduling. The browser connects through Think's authenticated WebSocket channel;
Telegram uses Think Messengers for webhook verification, per-thread routing,
streaming, and delivery. Existing deterministic tool handlers still perform
validation, transaction preparation, NAV/Swap Shield checks, and delegated
execution. Only conversation-directory metadata lives in KV; Think is the sole
owner of browser and Telegram transcripts.

Paid streaming responses verify x402 payment before the turn and settle actual
input/cached/output token usage at completion. Operators can set a rolling
24-hour inference spending limit in Settings, defaulting to 10 USDC when no
operator-specific value is stored. Browser and Telegram turns share one atomic
per-operator budget with reserve/settle/release handling.

## How It Works

### Two Execution Modes

**Manual mode** — The agent builds unsigned transaction calldata. The operator signs and broadcasts from their wallet (browser or any external agent).

**Delegated mode** — The vault owner sets up on-chain delegation to a CDP-managed agent wallet. The agent executes trades directly, gated by a 7-point validation and NAV shield.

### Delegation Flow

1. Operator connects wallet at `trader.rigoblock.com` and signs EIP-191 auth
2. Operator activates delegation per-chain — grants the agent wallet permission to call specific vault functions (`execute()`, `modifyLiquidities()`)
3. Agent wallet is generated per-vault using **CDP Server Wallet** (Coinbase Developer Platform) — keys are generated and stored by CDP in a TEE, never exist in our code or KV
4. On each trade: 7-point validation → NAV shield simulation → broadcast
5. Operator can revoke delegation at any time via `revokeAllDelegations()`

### Safety Guarantees

- **NAV Shield**: Simulates every trade's impact on vault Net Asset Value. Blocks any trade that would drop NAV > 10% vs the higher of pre-swap NAV or 24-hour baseline
- **Selector whitelist**: Only `execute()`, `modifyLiquidities()`, `multicall()`, and `depositV3()` — no `withdraw`, no `transferOwnership`
- **Target validation**: Transactions can only target the vault address itself
- **Gas caps**: Per-chain hard limits on gas spending
- **Slippage protection**: Default 1% (100 bps), enforced in swap calldata

## Getting Started — User Journey

The typical flow for a new operator using the web interface:

1. **Connect a wallet** — Open [trader.rigoblock.com](https://trader.rigoblock.com) and connect an existing wallet (MetaMask / WalletConnect).

2. **Fund your wallet with native currency** — Send a small amount of the chain's native token to cover gas.

3. **Create a Rigoblock smart pool** — Ask the agent to help you deploy one. You only need to provide a name, symbol, and base token. Example: _"Create a smart pool called MyFund with symbol MF using USDT as the base token on Arbitrum."_

4. **Mint smart pool tokens** — Fund the pool by minting tokens from your wallet against the base token balance. Example: _"Mint 1000 pool tokens by depositing 100 USDT into my vault."_ The agent will build and return the transaction for you to sign.

5. **Get an agent wallet** — Ask the agent: _"get yourself an agentic wallet"_. This provisions a dedicated CDP Server Wallet EOA for your vault — keys are stored in a hardware enclave by Coinbase and never leave CDP's infrastructure.

6. **Configure delegation** — In the app settings, enable delegation on each chain where you want the agent to act. Delegation is **per-chain** — enabling it on BSC does not enable it on Arbitrum. You choose which vault functions to delegate (e.g. swaps, LP, staking).

7. **Start operating** — The agent is now ready. Ask it to trade, provide liquidity, stake, bridge, or analyse your positions. By default the agent **asks for your confirmation** before executing any transaction.

8. **Optional — automated strategies** — You can create cron-based strategies (minimum 5-minute intervals) that run automatically. Strategies are **autonomous by default** (the agent executes immediately and notifies you via Telegram afterwards). You can set `autoExecute=false` per strategy if you want Telegram confirmation before each execution. All safety layers (NAV shield, delegation checks, selector whitelist) always apply.

> **Gas sponsorship note:** Agent wallets use Alchemy EIP-7702 gas sponsorship by default. You do not need to fund the agent wallet with ETH. If sponsorship is not configured for your deployment, the agent wallet address shown in the delegation setup screen will need a small ETH balance for gas.

---

## Supported Chains

| Chain | ID | DEX Sources |
|-------|----|-------------|
| Ethereum | 1 | 0x, Uniswap V2/V3/V4 |
| Base | 8453 | 0x, Uniswap V2/V3/V4 |
| Arbitrum | 42161 | 0x, Uniswap V2/V3/V4, GMX V2 |
| Optimism | 10 | 0x, Uniswap V2/V3/V4 |
| Polygon | 137 | 0x, Uniswap V2/V3/V4 |
| BNB Chain | 56 | 0x, Uniswap V2/V3/V4 |
| Unichain | 130 | Uniswap V2/V3/V4 |
| HyperEVM | 999 | Hyperliquid perps, Across bridging (USDC-only) |

### Cross-Chain Bridging

Cross-chain asset transfers and NAV synchronization via [Across Protocol](https://across.to). Supports:

- **Transfer mode** (NAV-neutral): Moves tokens between chains using a Virtual Supply model — NAV stays constant on both chains
- **Sync mode** (NAV-equalizing): Rebalances NAV across chains with a closed-form equalization formula
- **NAV equalization**: Deterministic calculation of optimal bridge amount to converge NAV across chain pairs
- All Ethereum-based supported chains as source and destination (HyperEVM bridges USDC only — the only token Rigoblock allows on that chain)

## DEX Integrations

### 0x Aggregator (Default)

Uses the [0x Swap API v2](https://0x.org) as the default DEX — aggregates 150+ liquidity sources for best price across all supported chains. Supports both exact-input (`sellAmount`) and exact-output (`buyAmount`) quotes.

### Uniswap

Two-step flow via the [Uniswap Trading API](https://trade-api.gateway.uniswap.org/v1):

1. **Quote**: `POST /quote` — returns pricing with routing across V2, V3, and V4 pools
2. **Swap**: `POST /swap` — returns Universal Router v2 calldata

Features:
- Routing types: CLASSIC, DUTCH_V2, PRIORITY, WRAP/UNWRAP, CHAINED
- Both exact-input and exact-output supported
- Native ETH pools (V4-native, distinct from WETH)
- `x-universal-router-version` pinned per chain (2.0 or 2.1.2), resolved from the live Rigoblock Authority adapter mapping — follows the governance adapter upgrade automatically

### GMX V2 (Perpetuals)

Arbitrum-only perpetual futures via GMX V2. Supports opening/closing long/short positions with leverage.

### Hyperliquid (Perpetuals)

HyperEVM-only perpetual futures via the Rigoblock `AHyperliquid` vault adapter — a **USDC-only** perps account on Hyperliquid Core. The pool's base token on HyperEVM must be USDC (the only token with a price feed there).

- **Deposit** bridges EVM USDC (6 decimals) into the Core perp account and activates the Core account if it doesn't exist yet
- **Withdrawal is two steps**: `USD_CLASS_TRANSFER` (perp margin → Core spot, 6 decimals) then `SPOT_SEND` (Core spot → HyperEVM; Core spot USDC uses 8-decimal core wei)
- Core→HyperEVM spot sends are charged gas (~0.0017 USDC-worth per send) from the remaining Core spot USDC — or from Core HYPE if the pool happens to hold it, but HYPE is never required. A pool's first-ever successful Core→EVM send additionally deducts a one-time 1 USDC activation fee (confirmed n=2: the second send deducted exactly the sent amount). The spot-send tool preflights a ≥ 0.1 USDC residual purely as a gas buffer; the one-time activation is not enforced (activation status isn't queryable) — the operator leaves ~1.1 USDC for a pool's first send, and a failed attempt charges nothing so they can retry smaller
- **Trading** uses CoreWriter limit orders behind `sendRawAction`: an IOC order without an explicit price behaves like a market order (1% slippage bound), `reduceOnly` orders decrease/close. Cross margin — collateral is global to the perp account; the positions report shows declared per-position leverage and global account leverage
- Account value is read from HyperEVM precompiles (`accountMarginSummary`, `spotBalance`, `coreUserExists`); per-position state (entry/mark/liq, PnL, orders) comes from the Hyperliquid Core info API
- After a deposit or spot-send, NAV-sensitive vault operations pause for the ~128s HyperCore settlement window

## x402 Payment Protocol

External AI agents pay for API access via [x402](https://x402.org) — USDC micropayments on Base (chain 8453).

| Endpoint | Method | Price | Description |
|----------|--------|-------|-------------|
| `/api/quote` | GET | $0.0020 | DEX price quote (no vault context) |
| `/api/quote/uniswap` | POST | $0.0021 | Uniswap Trading API quote with oracle enrichment |
| `/api/quote/0x` | GET | $0.0022 | 0x API quote with oracle enrichment |
| `/api/oracle/refresh` | POST | $0.0023 | Oracle price-feed refresh transaction builder |
| `/api/tools` | GET | $0.0024 | Tool catalog with JSON schemas |
| `/api/tools?toolName={name}` | POST | unique per tool ($0.0025 fallback) | Direct tool execution |
| `/api/chat` | POST | up to $0.20 | AI-powered DeFi response (billed by usage) |

Browser, Telegram, and external-agent requests all pay through x402. Each operator prefunds a deterministic billing wallet with USDC on Base; the worker signs a normal payment from that deposit for every browser or Telegram chat/tool call, then verifies and settles it through the facilitator. Telegram's webhook is public only at the transport layer—its in-worker paid calls follow the same rule, and insufficient funds block the request.

See [AGENTS.md](AGENTS.md) for the full external agent integration guide.

## Project Structure

```
src/
├── index.ts                 # Worker entry (Hono), cron handler
├── config.ts                # Chain config, gas caps, token maps
├── types.ts                 # Shared TypeScript types
├── abi/                     # Contract ABIs
│   ├── rigoblockVault.ts    #   Vault (IAUniswapRouter interface)
│   ├── erc20.ts             #   ERC-20
│   ├── gmx.ts               #   GMX V2
│   ├── hyperliquid.ts       #   AHyperliquid adapter + CoreWriter constants + precompiles
│   ├── poolFactory.ts       #   RigoblockPoolProxyFactory
├── llm/
│   ├── client.ts            # LLM provider routing + tool execution loop
│   ├── prompts.ts           # Modular system prompt (core + domain sections)
│   └── tools.ts             # Tool definitions (55+)
├── middleware/
│   └── x402.ts              # x402 payment gate + settlement
├── routes/
│   ├── chat.ts              # POST /api/chat (auth + execution mode)
│   ├── quote.ts             # GET  /api/quote (stateless pricing)
│   ├── delegation.ts        # Delegation management + execute
│   ├── gasPolicy.ts         # Gas sponsorship policy (Alchemy)
│   └── telegram.ts          # Telegram bot webhook + commands
└── services/
    ├── agentWallet.ts       # CDP Server Wallet (per-vault agent EOA via Coinbase)
    ├── auth.ts              # EIP-191 signature + vault ownership
    ├── bundler.ts           # ERC-4337 bundler (gas sponsorship)
    ├── crosschain.ts        # Cross-chain bridging (Across Protocol)
    ├── crosschainConfig.ts  # Bridgeable tokens + chain config
    ├── delegation.ts        # Delegation state (KV-backed)
    ├── execution.ts         # 7-point validation + NAV shield + broadcast
    ├── gmxTrading.ts        # GMX V2 perpetuals
    ├── gmxPositions.ts      # GMX position queries
    ├── hyperliquid.ts       # Hyperliquid account reads (precompiles + Core info API)
    ├── hyperliquidTrading.ts# Hyperliquid calldata builders (adapter + sendRawAction)
    ├── grgStaking.ts        # GRG staking via vault adapter
    ├── navGuard.ts          # NAV shield simulation (10% threshold)
    ├── telegram.ts          # Telegram Bot API helpers
    ├── telegramPairing.ts   # Telegram ↔ wallet pairing
    ├── tokenResolver.ts     # Dynamic token address resolution
    ├── uniswapTrading.ts    # Uniswap quote/swap (Trading API v1)
    ├── vault.ts             # On-chain vault reads
    ├── uniswapLP.ts         # Uniswap v4 LP positions
    └── zeroXTrading.ts      # 0x aggregator integration
skills/
├── index.ts                 # Skill runner (cron-triggered)
├── navsync.ts               # Cross-chain NAV sync skill
├── twap.ts                  # TWAP order execution skill
└── types.ts                 # Skill type definitions
public/
└── index.html               # Chat UI with wallet connect
```

## API Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/` | — | Chat UI |
| `POST` | `/api/chat` | x402 or operator auth | LLM chat with tool calling |
| `GET` | `/api/quote` | x402 | DEX price quote |
| `GET` | `/api/vault` | — | Vault info (on-chain read) |
| `GET` | `/api/chains` | — | Supported chains list |
| `GET` | `/api/health` | — | Health check + x402 pricing |
| `GET` | `/api/strategy-events` | — | Strategy run events (web polling) |
| `POST` | `/api/delegation/setup` | operator auth | Initialize delegation + provision CDP wallet |
| `GET` | `/api/delegation/status` | — | Delegation status |
| `POST` | `/api/delegation/execute` | operator auth | Execute via agent wallet |
| `GET` | `/api/gas-policy` | webhook | Gas sponsorship policy (Alchemy) |
| `POST` | `/messengers/telegram/webhook` | webhook secret | Telegram updates via Think Messengers |
| `POST` | `/api/telegram/pair` | — | Generate Telegram pairing code |
| `POST` | `/api/telegram/setup` | — | Register Telegram webhook |

## Setup

### Prerequisites

- [Node.js](https://nodejs.org/) 22.22.2+ (use `nvm use`)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/)
- Cloudflare account
- [Uniswap API key](https://developers.uniswap.org)
- [Alchemy API key](https://www.alchemy.com/)
- [CDP API credentials](https://portal.cdp.coinbase.com/) — for agent wallet generation

### Install & Run

```bash
yarn install
cp .dev.vars.example .dev.vars   # fill in API keys
yarn dev                         # → http://localhost:8787
```

### Secrets (production)

```bash
npx wrangler secret put UNISWAP_API_KEY
npx wrangler secret put ALCHEMY_API_KEY
npx wrangler secret put ZEROX_API_KEY
npx wrangler secret put ALCHEMY_GAS_POLICY_ID
npx wrangler secret put ALCHEMY_GAS_WEBHOOK_SIGNING_KEY
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_BOT_USERNAME     # without @
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put CDP_API_KEY_ID            # CDP Server Wallet
npx wrangler secret put CDP_API_KEY_SECRET        # CDP Server Wallet
npx wrangler secret put CDP_WALLET_SECRET         # CDP Server Wallet signing
```

Required deployment configuration is validated before every route. Missing or blank
secrets, bindings, or public URLs return a visible `503` listing the missing names;
the Worker does not silently degrade or substitute production configuration in Preview.
`PUBLIC_ORIGIN` and the environment-specific `TELEGRAM_WEBHOOK_URL` are declared
explicitly in both `[vars]` and `[previews.vars]`.

> **Note:** the default LLM is DeepSeek V4.1 Flash, served directly by the Cloudflare AI binding (no API key needed); `OPENAI_API_KEY` is an optional fallback. Set `aiApiKey` + `aiModel` per-request to use OpenAI, Anthropic, or any OpenAI-compatible provider.

### Deploy

```bash
yarn deploy                 # production: trader.rigoblock.com
yarn deploy:production      # explicit alias
```

### Staging

The `trader` Preview belongs to the existing `agentic-operator` Worker and is
available at `https://trader.staging.rigoblock.com`. It uses staging KV
and automatically isolated Durable Object storage. It enforces the same
authentication and real x402 payments as production. Previews have no cron
triggers, so staging cannot duplicate live production trades.

1. Set secrets in **Previews Base**. They are inherited by newly created Previews,
   not copied from production, and `.dev.vars` is only for local development:

   ```bash
   for key in \
     ALCHEMY_API_KEY ALCHEMY_GAS_POLICY_ID ALCHEMY_GAS_WEBHOOK_SIGNING_KEY \
     CDP_API_KEY_ID CDP_API_KEY_SECRET CDP_WALLET_SECRET \
     UNISWAP_API_KEY ZEROX_API_KEY COINGECKO_API_KEY OPENAI_API_KEY \
     LIGHTER_RPC_URL LIGHTER_DEVNET_BROWSER_URL LIGHTER_CORE_API_URL \
     TELEGRAM_BOT_TOKEN TELEGRAM_BOT_USERNAME TELEGRAM_WEBHOOK_SECRET; do
     npx wrangler preview base-config secret put "$key"
   done
   ```

   For the already-created `trader` Preview, use `npx wrangler preview secret put
   <KEY> --name trader` instead; later Base changes affect only new Previews.
   Optional features can use separate credentials or be omitted together with
   their corresponding functionality. Do not set `APP_ENV` on the Preview;
   leaving it unset keeps every production auth/payment check enabled.

2. Configure the integrated services below, then deploy:

   ```bash
   yarn deploy:staging
   npx wrangler preview secret list --name trader
   ```

   The custom domain requires access to the `rigoblock.com` Cloudflare zone.
   `trader.rigoblock.com` is production-only and has Preview access disabled.
   `staging.rigoblock.com` is Preview-only, so `<preview-name>.staging.rigoblock.com`
   serves Previews without a `*.trader.rigoblock.com` wildcard. The fallback
   `trader-agentic-operator.<account-subdomain>.workers.dev` URL is also available.

3. Register the initial Telegram webhook through `/api/telegram/setup`. Previews
   do not run cron, so production strategy schedules are never started there.

#### Integrated-service checklist

| Service | Staging setup |
| --- | --- |
| Cloudflare KV / Durable Objects | Staging KV is `agentic-operator-staging-KV` (`1de3d588f6c5465290886ba358bc6215`). It starts empty; do not copy production sessions, pairings, or pending operations into it. The staging Worker has an independent `PendingOperation` namespace. |
| Public URLs / discovery | `PUBLIC_ORIGIN` is `https://trader.staging.rigoblock.com`. Discovery documents, Telegram links, x402 resource metadata, and OpenAPI servers use this value. |
| Alchemy RPC | Prefer a dedicated staging key. Worker-to-Alchemy calls use the current environment's `PUBLIC_ORIGIN`. If domain restrictions are enabled, allowlist `https://trader.staging.rigoblock.com` for Preview and `https://trader.rigoblock.com` for production. |
| Alchemy Gas Manager | Use a separate policy with the required chains, contracts, selectors, and a small staging budget, then set `ALCHEMY_GAS_POLICY_ID`. Configure its custom-rule webhook with `approveOnFailure: false` and set the policy-specific `ALCHEMY_GAS_WEBHOOK_SIGNING_KEY`. Sponsorship is restricted to registered vault agent wallets. Reusing production agent EOAs or policies can spend production gas and affect the same delegated accounts. |
| Coinbase Developer Platform | Prefer a separate staging project for `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`, and `CDP_WALLET_SECRET`. With the same project, deterministic agent/billing wallets can be shared with production. x402 settlement remains real USDC on Base; use small balances and decide whether accounting requires a separate staging recipient/facilitator project. |
| Uniswap, 0x, CoinGecko | Use separate keys or explicitly share quota. Add the staging origin to each provider's allowlist if origin restrictions are enabled. |
| Telegram | Use a separate staging bot token, `TELEGRAM_BOT_USERNAME`, and `TELEGRAM_WEBHOOK_SECRET`. Keep `TELEGRAM_WEBHOOK_URL` on the custom staging domain and allow its webhook POST path in the zone security rules. Production and staging use different bots and independent pairing state, so they can remain active simultaneously. |
| Hyperliquid / GMX | These APIs normally need no origin allowlist change, but chain reads and writes are real. Use isolated test vaults and small amounts. |
| Lighter Devnet | Set the three private endpoint secrets separately. A shared devnet reset also affects staging state; use a separate devnet if independent resets are required. Lighter does not use Alchemy sponsorship. |
| Scheduled strategies / TWAP / NAV sync | Keep staging cron disabled until test vaults, delegation, billing, and notification behavior are verified. Enabling it runs the same strategy engine and can broadcast real transactions. |

For local staging behavior, `yarn dev:staging` uses the staging public origin
with local `.dev.vars` secrets. Local escape hatches still require
`APP_ENV=development` and must never be copied to deployed environment settings.

## Known Limitations

> **Alpha software — use with caution.** This project is in early development. The following limitations are known and will be addressed in future releases.

### AI / LLM Behaviour
- **The agent can hallucinate.** Like any LLM-based system, the agent may produce incorrect token addresses, amounts, or transaction descriptions.
- **Different AI models give different results.** The default model is DeepSeek V4.1 Flash (via Cloudflare AI). Switching to GPT-4, Claude Sonnet, or other models via `aiApiKey` / `aiModel` in the API request will change the agent's behaviour, tool-calling accuracy, and output quality.
- **Agent plans still require deterministic execution.** Think can coordinate multiple tools, but recurring and multi-step production workflows should use deterministic handlers and stored-operation confirmations rather than relying on an LLM to reconstruct a plan on every wake-up.

### Execution & Safety
- **Autonomous strategies are experimental.** Autonomous mode executes trades without manual confirmation. The on-chain safety layers (NAV shield, selector whitelist) still apply, but strategy logic is LLM-generated and may misfire on unusual market conditions. Monitor your first few autonomous runs.
- **Delegation is per-chain and per-selector.** Enabling delegation on one chain has no effect on other chains. Each chain requires its own on-chain setup transaction.

---

## Links

- **App**: [trader.rigoblock.com](https://trader.rigoblock.com)
- **Protocol docs**: [docs.rigoblock.com](https://docs.rigoblock.com)
- **Website**: [rigoblock.com](https://rigoblock.com)
- **Agent guide**: [AGENTS.md](AGENTS.md) — x402 integration for external AI agents
- **Security model**: [CLAUDE.md](CLAUDE.md) — mandatory rules for code contributors
- **Blog**: [mirror.xyz/rigoblock.eth](https://mirror.xyz/rigoblock.eth)
- **GitHub**: [github.com/rigoblock](https://github.com/rigoblock)

## License

MIT
