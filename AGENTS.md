# AGENTS.md — External Agent Integration Guide

> How external AI agents and code changes interact with the Rigoblock Agentic Operator.

## Overview

The service at `https://trader.rigoblock.com` exposes atomic operations through x402.
Payments are USDC on Base (`eip155:8453`). `/api/chat` uses the `upto` scheme and is
billed by actual processing cost; quote/tool endpoints use `exact` pricing.

| Endpoint | Method | Price | Result |
|----------|--------|-------|--------|
| `/api/quote` | GET | $0.0020 | DEX quote |
| `/api/quote/uniswap` | POST | $0.0021 | Uniswap quote + oracle fields |
| `/api/quote/0x` | GET | $0.0022 | 0x quote + oracle fields |
| `/api/oracle/refresh` | POST | $0.0023 | Oracle refresh transaction |
| `/api/tools` | GET | $0.0024 | Tool catalog and JSON schemas |
| `/api/tools?toolName={name}` | POST | unique per tool ($0.0025 fallback) | Direct tool invocation |
| `/api/chat` | POST | up to $0.20 | Natural-language operation, billed by usage |
| `/api/delegation/execute` | POST | $0.002706 | Execute a reviewed stored operation; no LLM or rebuild |

Chat charges cover the whole HTTP request, not each internal tool call. Think requests use
reported token usage; requests without provider usage fail rather than guessing a character-based price.
Direct tool prices are selected from `toolName` (special prices include quote $0.0020,
oracle $0.0023, deployment $0.0026). Every registered base/skill tool has a unique price in
one-micro-USDC increments, while unregistered future tools use the fallback. One chat request
may still call several tools, so use `toolCalls` for the execution sequence and
`PAYMENT-RESPONSE` for settlement telemetry. LLM-backed chat adds a $0.001 base request
fee to reported token usage with a 10% markup, capped at $0.20; tool-only requests keep
their exact tool price. Stored-operation execution has its own independent $0.002706
tariff—it does not reuse the preparation tool's price or inference usage. The dedicated endpoint
is `/api/delegation/execute`; legacy `/api/chat`
`operationId` confirmations use that same execution tariff. Chain `8453` in the x402
configuration refers to Base, the USDC payment network—not the vault transaction chain.
Stored operations retain and execute on their own prepared `chainId` on any supported chain.

Settlement occurs only for 2xx responses. `PAYMENT-RESPONSE` contains the receipt.

## Access and authentication

### x402 only

Payment grants quotes, reads, analysis, and unsigned calldata. It does not authorize
vault execution.

### x402 + operator proof

Delegated execution additionally requires:

1. `operatorAddress` is the vault owner on the operation's chain; ownership is never inferred from another chain.
2. `authSignature` is an EIP-191 signature of the message below, or a valid session token.
3. The exact vault selector is delegated on-chain to the prepared agent executor.

```
Welcome to Rigoblock Operator

Sign this message to verify your wallet and access your smart pool assistant.
Session version: 3

Timestamp: 1741700000000
```

Signatures are valid for 24 hours and redeemed once for a session token, whether presented
in headers or a JSON body. Replaying a redeemed raw signature is rejected everywhere. The
browser never persists raw signatures in `localStorage`; only the device-bound session is
reused. Session version 3 invalidates all pre-v3 sessions and signatures after the security
upgrade, requiring a one-time re-authentication. Set `executionMode: "delegated"`;
`confirmExecution: true` auto-executes a single prepared
transaction. Without it, the response contains calldata and an `operationId`. Confirm by
posting that ID to the same endpoint: this executes the exact stored bundle without
re-running the LLM. Multi-transaction responses always require this explicit stored-bundle
confirmation. Operation IDs are random UUIDs with independent per-ID state; two prepared
operations never overwrite one another. Consumption is atomic in a per-operation Durable
Object, including concurrent confirmations. Unconfirmed records expire after 5 minutes;
consumed records are deleted immediately. There is no legacy KV operation store and no
client-supplied `to`, `data`, or `value` input—only the operation ID plus operator/vault
authentication and chain context. The stored bundle contains every displayed transaction;
no historical or merely "latest" operation is selected implicitly.

The zero vault address means "no vault yet" and enables pool deployment without an
ownership check. Never ownership-check the zero address.

Optional chat overrides: `aiApiKey`, `aiModel`, `aiBaseUrl`. Provider priority is the
user-supplied key, Workers AI binding, then server OpenAI fallback. When `aiApiKey` is
present, inference is billed by the caller's own provider and Rigoblock does not add an
inference charge or reserve the 24-hour inference budget. Deterministic tool execution
retains its exact x402 price on every chat path; this is not a payment bypass.

### Sessions

- Redemption stores `sess-redeem:<sha256(sig)>`; sessions use `sess:<sha256(token)>`
  with a 24h TTL and are returned as `X-Session-Token`.
- Sessions bind to a salted hash of device ID + User-Agent (`computeNetworkHash`), not
  the rotating egress IP. The browser sends `X-Device-Id`; clients without one bind to UA.
- Header re-presenting a signature from the same context is idempotent for concurrent page
  loads. Raw body signatures are never reissued. A different context requires a fresh
  signature. Neither signatures nor sessions skip x402 payment.
- Session-authenticated routes call `verifyOperatorOwnership`, not signature verification.
  Invalid/expired credentials return 401 so clients re-sign.

Frontend storage keys are `rigoblock_device_id` and `rigoblock_session_<address>`.
`apiHeaders()` sends the device/session headers and captures rotated session tokens.
Browser chat uses Think's native `/agents/rigoblock-agent/chat:<id>` WebSocket channel.
The Worker authenticates the session and checks conversation ownership before routing;
Think owns streaming, reconnection, recovery, and transcripts. Browser turns use the same
prefunded-wallet verification and post-turn actual-cost settlement as Telegram. Internal payments are signed and verified before inference, then settled at actual cost after completion.

### Telegram

Pairing codes are single-use, 6 characters, and expire after 5 minutes. Five failed
attempts lock a Telegram user for 15 minutes. Pairing records persist until the operator
resets them. Webhooks authenticate with the webhook secret and Telegram `from.id`.
One bot has one webhook URL, so production
and Preview cannot consume updates concurrently with the same bot; use a separate Preview bot.

Think Messengers owns normal Telegram webhook handling, per-thread conversations,
streaming, and delivery. Dynamic sub-agent bootstrap requires the actual `RigoblockThink`
class export and DO namespace; the legacy `RigoblockAgent` namespace remains for existing
browser conversations. `TELEGRAM_WEBHOOK_URL` is the environment-specific custom-domain
webhook; pairing and cron use that same value. The zone security rule must allow POST
to `/messengers/telegram/webhook` on that hostname.
Each private Telegram thread has an isolated messenger sub-agent and transcript under
the root `telegram-v2` agent. Think's native `conversation(event)` resolver loads the
pairing and stores the active vault configuration in that exact sub-agent; turn setup
does not depend on `ctx.messenger` or `getMessengerContext()`. `/start CODE` and
`/pair CODE` perform deterministic, persistence-checked vault pairing; plain `/start`
reports the actual KV-backed status without inference. `/swapshield <pct>` and
`/swapshield reset` are deterministic operator commands that update the paired operator's
operator-scoped `ShieldSettings` Durable Object, returning its confirmation without inference.
Web settings and tool checks use the same strongly consistent object;
the chat agent has no shield-setting API. `/navshield <pct>`,
`/navshield reset`, and `/navshield disable` use the same deterministic confirmation path;
disable sets 100% and retains transaction simulation. Reset deletes that thread's sub-agent through the root agent. The
webhook transport is public, but Telegram chat and
execution confirmations are not payment-exempt. Think verifies current vault ownership on the active chain, then signs and verifies the paired operator's
prefunded billing payment before inference and settles actual usage through the same
x402 resource server after the turn. Resetting Telegram through Settings clears the pairing and
Think messenger history, allowing a fresh pair without using BotFather. Prepared delegated
transactions use the same stored operation and executor on web and Telegram. A small
Telegram adapter renders Execute/Cancel and consumes that exact operation on callback;
ordinary Telegram chat remains entirely Think-owned. Missing funds or verification
failure blocks the request. Stored-operation confirmation
remains the final execution boundary. Telegram pairings created before auth v3 are rejected
and must be re-established, so the session upgrade cannot leave a previously linked attacker connected.

## Safety guarantees

Delegated transactions enforce operator ownership, exact-selector delegation, target and
executor validation, gas/fees, and simulation. Additional controls:

- **NAV shield:** simulates `multicall([tx, updateUnitaryValue])` from the vault owner and
  blocks excessive unit-value loss (default 10%). Trading, including Hyperliquid/Lighter
  orders, is never exempt. Once breached, trading stops while NAV-neutral recovery works.
- **NAV-neutral exception:** Hyperliquid deposits/Core→EVM spot sends, Lighter
  deposits/withdrawals, and pool `mint` simulate the raw transaction because settlement
  locks make a trailing NAV update revert. Reverts still block; there is no threshold
  comparison. The agent is never delegated `mint`.
- **Slippage:** default 1%, clamped to 0.1%–5%.
- **Swap shield:** DEX quote versus BackgeoOracle 5-minute TWAP, default maximum 5%
  divergence. External agents cannot change slippage or shield settings.
- **Gas and calldata:** real server-side gas estimation is mandatory; never emit `gas:
  "0x0"`. Pin `blockTag: "latest"` for estimates and transaction-path `eth_call`s.

Agents cannot drain assets to external addresses, call arbitrary contracts, escalate via
multicall, modify delegation/safety settings, or exceed gas caps. `withdraw` and
`transferOwnership` are never delegated. Multicall itself is not delegated; admin methods
remain owner-only. `/api/delegation/execute` accepts only an `operationId` for a transaction
prepared through the normal tool safety stack—never arbitrary caller-supplied calldata, which
would lack trustworthy quote data for Swap Shield validation.

## HTTP usage

### Quotes

`GET /api/quote?sell=ETH&buy=USDC&amount=1&chain=8453` returns human-readable amounts,
price, routing, gas, and chain ID. Uniswap and 0x proxies preserve their native responses
and append `priceFeedExists`, `deltaBps`, and `oracleAmount`. The 0x route accepts
`sellAmount` or `buyAmount`.

### Tool catalog and invocation

`GET /api/tools` returns names, descriptions, JSON schemas, categories, auth requirements,
read-only flags, and prices. Tool failures return the sanitized `message` plus a machine-readable
`code` and an appropriate HTTP status. Think receives that same normalized error object so it can
explain the failure without custom per-provider wording. Invoke with:

```json
{
  "arguments": {},
  "chainId": 8453,
  "vaultAddress": "0x...",
  "operatorAddress": "0x...",
  "authSignature": "0x...",
  "authTimestamp": 1741700000000,
  "executionMode": "delegated",
  "confirmExecution": false
}
```

### Chat

`POST /api/chat` accepts `messages`, `chainId`, optional vault/operator/auth fields, and
execution settings. It returns `reply`, optional `transaction`/`transactions`,
`operationId`, and execution results after broadcast. Optional `conversationId` selects a
persistent Think conversation; omit it for an ephemeral request-scoped agent. Paid turns
settle actual token usage after completion. Browser streaming uses Think's native WebSocket
channel rather than a custom SSE protocol. `inferenceDailyLimitUsd` can set a
rolling 24-hour limit for a verified operator, shared with Telegram turns. The default
limit is 10 USDC when no operator-specific value is stored. Conversation
management endpoints live under `/api/conversations` and require operator authentication.

## Composability and code discipline

Each chat request handles one operation: spot swaps, GMX/Hyperliquid/Lighter perpetuals,
Uniswap v4 LP, GRG staking, cross-chain operations, vault management, delegation, TWAP,
strategies, or chain switch. It does not provide multi-step orchestration, historical
analysis, APR estimates, lending, arbitrary reads, or separate token approvals. External
orchestrators plan externally and execute one step per call.

Code changes must follow these rules:

1. Fix root causes; do not add fallback or special-case layers that guess at correctness.
2. Keep deterministic validation in tools/services. The LLM routes intent and relays
   results; amounts, routes, tolerances, and safety decisions belong to code.
3. User-facing text uses only known labels and numbers. Do not invent causes, expose raw
   tool names, or claim execution without evidence.

Vault tools are `deploy_smart_pool`, allowance-aware `fund_pool` (approve→mint),
`upgrade_pool`, and `update_nav`. `update_nav` stores a fresh on-chain reference NAV after
rebalances; its preview matches the on-chain log. Token mappings are global per chain and
symbol with a 30-day TTL. Distinct addresses for the same symbol are preserved and require
explicit disambiguation. Direct contract addresses are verified once with one `symbol()` RPC
call and reused by label and symbol lookups; they are not tied to a vault or operator.

## Supported chains

| Chain | ID | Short name |
|-------|----|------------|
| Ethereum | 1 | `ethereum` |
| Base | 8453 | `base` |
| Arbitrum | 42161 | `arbitrum` |
| Optimism | 10 | `optimism` |
| Polygon | 137 | `polygon` |
| BNB Chain | 56 | `bsc` |
| Unichain | 130 | `unichain` |
| HyperEVM | 999 | `hyperevm` |
| Sepolia (testnet) | 11155111 | `sepolia` |
| Lighter Devnet (testnet) | 19529 | `lighter` |

Lighter RPC/explorer/Core API endpoints are private environment values
(`LIGHTER_RPC_URL`, `LIGHTER_DEVNET_BROWSER_URL`, `LIGHTER_CORE_API_URL`), never
hardcoded. It has no sponsored gas, oracle, or DEX support.

## Hyperliquid (HyperEVM, USDC-only)

Pools use `AHyperliquid` (`deposit`, `depositFor`, `sendRawAction`) with USDC as the base
token. Tools cover positions, markets, deposit, orders, cancellation, perp→spot transfer,
and spot→EVM withdrawal.

- Deposit activates the Core perp account (`destinationDex = 0`). Withdrawal is two steps:
  `hyperliquid_usd_class_transfer`, then `hyperliquid_spot_send`. Spot→perp is rejected.
- Core→EVM sends pay Core gas from spot USDC (or HYPE if externally supplied). The first
  successful send also charges a one-time 1 USDC activation fee. The tool preflights a
  0.1 USDC gas residual and tells operators to leave about 1.1 USDC for a first send.
  CoreWriter does not revert on Core failure, so this preflight is required.
- Orders use perp asset IDs below 10000. No price means an IOC market order anchored to
  best bid/ask with a 1% bound; an explicit price creates a GTC limit unless `tif` is
  `ioc` or `alo`. Tools enforce tick/significant-figure rules and support `reduceOnly`.
- Margin is cross/global. NAV-relevant account value and activation come from HyperEVM
  precompiles; per-position details and open orders come from `api.hyperliquid.xyz/info`.
- Activation is read directly from `coreUserExists` (`0x810`), cached briefly, and used
  only for prompts. Unknown activation never blocks; enforcement remains on-chain.
- Deposits/spot sends create a short NAV/trading settlement lock. Cross-chain HyperEVM
  transfers are USDC-only.
- HyperEVM sponsored execution uses deterministic sma-b accounts, not EIP-7702. The agent
  EOA owns/signs for the account; delegation is granted to both sma-b and EOA. Stored
  `from == sca` requires the sponsored path; `from == agent EOA` uses direct broadcast.
  Other chains use 7702 when included in the Alchemy Gas Manager policy.

## Lighter Devnet (chain 19529)

Pools use `ALighter`, USDC-only. Reads are `lighter_get_positions`,
`lighter_get_markets`, and `lighter_get_request_status`; writes cover deposit, withdrawal,
limit/market orders, and cancellation.

- The first deposit creates the Core account. Order/withdraw drafts fail fast only when
  activation is definitely absent; read failure never blocks. A devnet reset requires
  deposit→trade again.
- Core writes are asynchronous: EVM success means request acceptance, not a fill. Always
  surface the request ID and use `lighter_get_request_status`. Empty-book IOC orders are
  cancelled.
- Orders enforce market minimum base/quote amounts. Margin is cross at the market default;
  adequacy is a warning because the default fraction is not readable on-chain. Resting GTT
  orders expire in 5 minutes–30 days and may be cancelled later at matching.
- Markets are tracked automatically on first order and untracked only with neither a
  position nor open orders. Supported IDs are 0 ETH, 1 BTC, 2 SOL, and 3 DOGE; decimals
  come from `LIGHTER_MARKET_DECIMALS`/`LighterConstants`.
- Adapter writes lock NAV/trading for 16 seconds. Trading retains the standard NAV shield;
  deposits/withdrawals are NAV-neutral.
- READ_CORE responses except transaction status use `(bool found, bytes data)`;
  `found=false` means absent, not an error. Decoders enforce tuple shapes. Position reports
  derive entry price and mark-based uPnL; liquidation price and a full open-order list are
  unavailable on-chain.
- Funding accrues in Core collateral but is not included in on-chain NAV, so REST and
  on-chain collateral may differ by accrued funding.
- The optional Core account REST endpoint may supplement reports after resolving the
  account index through READ_CORE. Order listing requires per-account Schnorr keys; do not
  add server-held keys.
- Non-Alchemy RPC transports use `retryCount: 0`; `instrumentedFetch` attaches a no-op
  rejection handler so abandoned timed-out fetches cannot kill a Worker isolate.


## Deployment environments

Production remains at `https://trader.rigoblock.com`. Staging is the `trader`
Preview of the same `agentic-operator` Worker, available at
`https://trader.staging.rigoblock.com` after `yarn deploy:staging`. It uses a
separate KV namespace, Durable Object storage, secrets, and `PUBLIC_ORIGIN`,
not a second Worker. Staging enforces the same real x402 payments and
transaction safety checks; it is not a free-payment environment. Its cron
trigger is disabled to prevent duplicate live strategies.

Required secrets, bindings, `PUBLIC_ORIGIN`, and `TELEGRAM_WEBHOOK_URL` are validated
before every route. Missing or blank values return a visible `503` naming the absent
configuration; Preview never silently falls back to production secrets or origin. Both
URLs are explicit in `[vars]` and `[previews.vars]`.

The Worker uses partial bundling for startup CPU safety: `build.command`
prebundles the GMX SDK as `src/services/gmxSdkRuntime.js`, attached as an
additional ES module and loaded only for GMX operations. Keep it out of the main
startup bundle; do not remove the additional-module rule or its require shim.

See the staging and integrated-service checklist in `README.md` before deploying
or enabling Telegram, gas sponsorship, or scheduled transactions.
