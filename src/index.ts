/**
 * Agentic Operator — Cloudflare Worker Entry Point
 *
 * AI-powered trading assistant for Rigoblock vaults.
 * The agent builds unsigned transactions; the operator signs from their wallet.
 *
 * Routes:
 *   GET  /                → Chat UI (static HTML)
 *   POST /api/chat        → LLM chat with tool calling (returns unsigned txs)
 *   GET  /api/quote       → Direct Uniswap quote (no LLM)
 *   GET  /api/chains      → Supported chains list
 *   GET  /api/health      → Health check
 */

import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env, AppVariables } from "./types.js";
import { chat } from "./routes/chat.js";
import { conversations } from "./routes/conversations.js";
import { quote } from "./routes/quote.js";
import { quoteUniswap } from "./routes/quoteUniswap.js";
import { quote0x } from "./routes/quote0x.js";
import { delegation } from "./routes/delegation.js";
import { gasPolicy } from "./routes/gasPolicy.js";
import { telegram, handleTelegramAction, handleTelegramPairing } from "./routes/telegram.js";
import { settings } from "./routes/settings.js";
import { billing } from "./routes/billing.js";
import { tools as toolsRoute } from "./routes/tools.js";
import { oracle } from "./routes/oracle.js";
import { SUPPORTED_CHAINS, TESTNET_CHAINS, LIGHTER_DEVNET_CHAIN_ID, sanitizeError } from "./config.js";
import { initTokenResolver } from "./services/tokenResolver.js";
import { getVaultInfo } from "./services/vault.js";
import { mapWithConcurrencySettled } from "./services/concurrency.js";
import { withRpcMetrics, getRpcMetrics } from "./services/rpcMetrics.js";
import { createX402Middleware, getProtectedRoutes } from "./middleware/x402.js";
import { createOperatorAuthMiddleware } from "./middleware/operatorAuth.js";

import { runAllSkills } from "./skills/index.js";
import { getTwapEvents } from "./skills/twap.js";
import { DEFAULT_TOOL_X402_PRICE } from "./llm/tools.js";
import { ensureWebhookRegistered, getWebhookSecret, TELEGRAM_AGENT_NAME } from "./services/telegram.js";
import { withEnv } from "./services/envContext.js";
import { DEFAULT_PUBLIC_ORIGIN, getPublicOrigin, publicUrl } from "./services/publicOrigin.js";
import { validateEnvironmentConfig } from "./services/devMode.js";
import type { Address } from "viem";
import { PendingOperation } from "./services/pendingOperation.js";
import { InferenceBudget } from "./services/inferenceBudget.js";
import { ShieldSettings } from "./services/shieldSettings.js";
import { RigoblockThink } from "./agent/RigoblockThink.js";
import { ThinkMessengerStateAgent } from "@cloudflare/think/messengers";
import { getAgentByName, routeAgentRequest } from "agents";

export { PendingOperation, InferenceBudget, ShieldSettings, RigoblockThink, RigoblockThink as RigoblockAgent, ThinkMessengerStateAgent };

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

// Global error handler: any exception that escapes a route's own try/catch
// (middleware failures, unhandled service errors) becomes a clean JSON 500
// instead of a Cloudflare Error 1101 "Worker threw exception" HTML page that
// tells the user nothing.
app.onError((err, c) => {
  console.error(`[unhandled] ${c.req.method} ${c.req.url}:`, err);
  return c.json({ error: sanitizeError(err instanceof Error ? err.message : "Internal error") }, 500);
});

// ── Middleware ─────────────────────────────────────────────────────────
app.use("*", async (c, next) => {
  const configError = validateEnvironmentConfig(c.env);
  if (configError) {
    console.error(`[security] ${configError}`);
    if (c.req.header("accept")?.includes("text/html")) {
      return c.html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Rigoblock Trader — configuration error</title></head>
<body style="font-family:system-ui;max-width:760px;margin:4rem auto;padding:0 1rem;color:#eee;background:#111">
<h1>Rigoblock Trader cannot start</h1>
<p>The deployment is missing required configuration. Restore the listed settings and redeploy; the app will not run with incomplete credentials.</p>
<pre style="white-space:pre-wrap;color:#ff9b9b">${configError}</pre></body></html>`, 503);
    }
    return c.json({ error: "Invalid deployment configuration", detail: configError }, 503);
  }
  await next();
});

app.use("*", cors({
  allowHeaders: [
    "Content-Type",
    "PAYMENT-SIGNATURE",
    "X-Operator-Address",
    "X-Auth-Signature",
    "X-Auth-Timestamp",
    "X-Session-Token",
    "X-Device-Id",
  ],
  exposeHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", "X-Session-Token"],
}));

// RPC metrics: count HTTP RPC requests during this Worker invocation and
// expose the count in the response header. Must be early so all RPC calls
// happen inside the AsyncLocalStorage context.
app.use("*", async (c, next) => {
  await withRpcMetrics(async () => {
    await next();
    const metrics = getRpcMetrics();
    if (metrics) {
      c.header("X-RPC-Calls", String(metrics.snapshot().rpcCalls));
    }
  });
});

// Set a permissive CSP so the browser enforces it alongside any report-only policy.
app.use("*", async (c, next) => {
  await next();
  c.header(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; font-src 'self';"
  );
});

// Initialise token resolver KV on every request. Auth verification is
// idempotent (see auth.ts): the x402 middleware and the route handler both
// verify the same credentials within one request, with no consumption side
// effects.
app.use("*", async (c, next) => {
  if (c.env.KV) initTokenResolver(c.env.KV, c.env.COINGECKO_API_KEY);
  await withEnv(c.env, next);
});

// x402 payment gate — charges EVERY caller for /api/chat, /api/quotes, /api/tools.
// No exemptions: the UI pays through the x402 client like any external agent.
// Think's internal browser/Telegram billing uses that same resource server.
app.use("*", createOperatorAuthMiddleware());
app.use("*", createX402Middleware());

// ── API Routes ────────────────────────────────────────────────────────

app.post("/session", (c) => {
  const auth = c.get("operatorAuth");
  return auth ? c.json({ ok: true }) : c.json({ error: "Authentication required" }, 401);
});

app.all("/agents/*", async (c) => {
  const auth = c.get("operatorAuth");
  if (!auth) return c.json({ error: "Authentication required" }, 401);
  const segments = new URL(c.req.url).pathname.split("/");
  if (segments[2] !== "rigoblock-agent") {
    return c.json({ error: "Conversation access denied" }, 403);
  }
  const name = decodeURIComponent(segments[3] || "");
  if (!name.startsWith("chat:")) return c.json({ error: "Conversation access denied" }, 403);
  const records = await c.env.KV.get<Array<{ id: string }>>(`conv-index:${auth.address.toLowerCase()}`, "json") || [];
  if (!records.some((record) => record.id === name.slice(5))) {
    return c.json({ error: "Conversation access denied" }, 403);
  }
  if (!c.env.RIGOBLOCK_AGENT) return c.json({ error: "Think agent binding is not configured" }, 503);
  const agent = await getAgentByName(c.env.RIGOBLOCK_AGENT, name);
  await agent.setOperator(auth.address);
  return (await routeAgentRequest(c.req.raw, c.env)) ?? c.notFound();
});

app.all("/messengers/*", async (c) => {
  if (c.req.method === "POST") {
    const action = await handleTelegramAction(c);
    if (action) return action;
    const pairing = await handleTelegramPairing(c);
    if (pairing) return pairing;
  }
  if (!c.env.RIGOBLOCK_AGENT) return c.json({ error: "Think agent binding is not configured" }, 503);
  const agent = await getAgentByName(c.env.RIGOBLOCK_AGENT, TELEGRAM_AGENT_NAME);
  return agent.fetch(c.req.raw);
});

app.route("/api/chat", chat);
app.route("/api/conversations", conversations);
app.route("/api/quote", quote);
app.route("/api/quote/uniswap", quoteUniswap);
app.route("/api/quote/0x", quote0x);
app.route("/api/oracle", oracle);
app.route("/api/tools", toolsRoute);
app.route("/api/delegation", delegation);
app.route("/api/gas-policy", gasPolicy);
app.route("/api/telegram", telegram);
app.route("/api/settings", settings);
app.route("/api/billing", billing);

// ── Vault info (no auth, no LLM — simple on-chain read) ──────────────
// Tries the requested chain first, then all other supported chains.
app.get("/api/vault", async (c) => {
  const address = c.req.query("address");
  const preferredChain = Number(c.req.query("chain") || "1");
  if (!address || address.length !== 42) {
    return c.json({ error: "address query param required (0x…)" }, 400);
  }

  try {
    // Fast path: try the requested chain
    try {
      const info = await getVaultInfo(preferredChain, address as Address);
      return c.json({ ...info, chainId: preferredChain });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("not configured")) {
        return c.json({ error: "Vault lookup unavailable", detail: sanitizeError(message) }, 503);
      }
      // Not found on this chain — try all others in parallel
    }

    const otherChains = [...SUPPORTED_CHAINS, ...TESTNET_CHAINS].filter(
      (ch) => ch.id !== preferredChain,
    );
    const results = await mapWithConcurrencySettled(
      otherChains,
      async (ch) => {
        const info = await getVaultInfo(ch.id, address as Address);
        return { ...info, chainId: ch.id };
      },
    );
    const found = results.find((r) => r.status === "fulfilled");
    if (found && found.status === "fulfilled") {
      return c.json(found.value);
    }
    const configurationFailure = results.find((result) =>
      result.status === "rejected" && String(result.reason).includes("not configured")
    );
    if (configurationFailure) {
      return c.json({ error: "Vault lookup unavailable", detail: "RPC configuration is incomplete" }, 503);
    }

    return c.json({ error: "Not a valid Rigoblock vault on any supported chain" }, 404);
  } catch (err) {
    console.error("[vault] Error:", err);
    return c.json({ error: "Failed to fetch vault info" }, 500);
  }
});

// ── Supported chains ──────────────────────────────────────────────────
app.get("/api/chains", (c) => {
  const includeTestnet = c.req.query("testnet") === "true";
  const chains = includeTestnet
    ? [...SUPPORTED_CHAINS, ...TESTNET_CHAINS]
    : SUPPORTED_CHAINS;

  // Per-chain details that must never be part of the static lists: private
  // devnet endpoints injected via env vars. Keyed by chain id string; only
  // present when the env vars are set. Never include Alchemy-keyed URLs.
  const lighterRpcUrl = c.env.LIGHTER_RPC_URL;
  const lighterExplorerUrl = c.env.LIGHTER_DEVNET_BROWSER_URL;
  const details: Record<string, {
    rpcUrl?: string;
    blockExplorerUrl?: string;
    nativeCurrency?: { name: string; symbol: string; decimals: number };
  }> = {};
  if (lighterRpcUrl || lighterExplorerUrl) {
    details[String(LIGHTER_DEVNET_CHAIN_ID)] = {
      ...(lighterRpcUrl ? { rpcUrl: lighterRpcUrl } : {}),
      ...(lighterExplorerUrl ? { blockExplorerUrl: lighterExplorerUrl } : {}),
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    };
  }

  return c.json({ chains, details });
});

// ── Strategy events (polling endpoint for web chat notifications) ──
app.get("/api/strategy-events", async (c) => {
  const vault = c.req.query("vault");
  if (!vault || vault.length !== 42) {
    return c.json({ error: "vault query param required (0x…)" }, 400);
  }
  const since = Number(c.req.query("since") || "0");
  const twapEvents = await getTwapEvents(c.env.KV, vault, since || undefined);

  const normalizedTwapEvents = twapEvents.map((e) => ({
    type: "twap" as const,
    timestamp: e.timestamp,
    success: e.success,
    twapOrderId: e.orderId,
    summary: e.success
      ? `Slice ${e.sliceNumber}/${e.totalSlices}: ${e.sellAmount} → ${e.buyAmount}`
      : `Slice ${e.sliceNumber}/${e.totalSlices} failed: ${e.error || "unknown error"}`,
  }));

  const events = normalizedTwapEvents.sort((a, b) => a.timestamp - b.timestamp);

  return c.json({ events });
});

// ── Health check ──────────────────────────────────────────────────────
app.get("/api/health", (c) =>
  c.json({
    status: "ok",
    version: "0.7.0",
    features: [
      "manual-execution",
      "vault-delegation",
      "tx-simulation",
      "tx-monitoring",
      "x402-payments",
      "automated-strategies",
    ],
    x402: {
      accepts: [
        {
          network: "eip155:8453",
          token: "USDC",
          facilitator: "https://api.cdp.coinbase.com/platform/v2/x402",
        },
      ],
      payTo: "0xA0F9C380ad1E1be09046319fd907335B2B452B37",
      paidRoutes: {
        "POST /api/chat": "up to $0.20 (billed by usage, ~$0.003-$0.015)",
        "GET /api/quote": "$0.0020",
        "POST /api/quote/uniswap": "$0.0021",
        "GET /api/quote/0x": "$0.0022",
        "POST /api/oracle/refresh": "$0.0023",
        "GET /api/tools": "$0.0024",
        "POST /api/tools": "unique per registered tool (fallback $0.0025)",
        "POST /api/delegation/execute": "$0.002706 (dedicated execution)",
      },
    },
  }),
);

// ── Agent discovery ───────────────────────────────────────────────────

// GET /api — returns 402 so x402 scanners detect our payment-gated API.
// Describes available paid endpoints; any agent can use this as an entry point.
app.get("/api", (c) => {
  c.header(
    "PAYMENT-REQUIRED",
    Buffer.from(
      JSON.stringify({
        x402Version: 2,
        error: "Payment required to access this API",
        resource: { url: publicUrl("/api"), description: "Rigoblock Agentic Operator API", mimeType: "application/json" },
        accepts: [
          { scheme: "exact", network: "eip155:8453", amount: "2000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0xA0F9C380ad1E1be09046319fd907335B2B452B37", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
          { scheme: "upto", network: "eip155:8453", maxAmount: "100000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0xA0F9C380ad1E1be09046319fd907335B2B452B37", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
        ],
      }),
    ).toString("base64"),
  );
  return c.json(
    {
      x402Version: 2,
      error: "Payment required",
      description:
        "Rigoblock Agentic Operator — AI-powered DeFi trading for smart vaults. " +
        "Pay per request in USDC on Base. See /.well-known/x402.json for endpoint list.",
      discoveryUrl: publicUrl("/.well-known/x402.json"),
      openApiUrl: publicUrl("/openapi.json"),
      endpoints: Object.fromEntries(
        x402EndpointMetadata().map((endpoint) => [
          `${endpoint.method.toUpperCase()} ${endpoint.path}`,
          { price: endpoint.price, description: endpoint.description },
        ]),
      ),
      accepts: [
        { scheme: "exact", network: "eip155:8453", amount: "2000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0xA0F9C380ad1E1be09046319fd907335B2B452B37", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
        { scheme: "upto", network: "eip155:8453", maxAmount: "100000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0xA0F9C380ad1E1be09046319fd907335B2B452B37", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
      ],
    },
    402,
  );
});

// Homepage — serves index.html with Link headers for RFC 8288 agent discovery.
// The [assets] binding would serve it silently without headers; we intercept
// here so agents receive machine-readable API pointers on every page load.
app.get("/", async (c) => {
  const response = await c.env.ASSETS.fetch(c.req.raw);
  const headers = new Headers(response.headers);
  headers.set(
    "Link",
    [
      '</openapi.json>; rel="service-desc"',
      '</.well-known/ai-plugin.json>; rel="describedby"',
      '</.well-known/api-catalog>; rel="api-catalog"',
      '</llms.txt>; rel="llms"',
      '</sitemap.xml>; rel="sitemap"',
    ].join(", "),
  );
  // Prevent stale HTML after deploy — the frontend must always match the worker API.
  headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
  headers.set("Pragma", "no-cache");
  headers.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; font-src 'self';"
  );
  headers.set("Expires", "0");
  return new Response(response.body, { status: response.status, headers });
});

// llms.txt — concise agent guide with operation-specific prices and discovery links.
app.get("/llms.txt", (c) => {
  c.header("content-type", "text/plain; charset=utf-8");
  const lines = [
    "# Rigoblock Agentic Operator",
    "",
    "AI-powered DeFi trading for Rigoblock smart vaults: swaps, cross-chain bridges, Uniswap v4 LP, GMX and Hyperliquid perpetuals, GRG staking, vault deployment, and aggregated NAV.",
    "",
    "## Paid operations (USDC on Base via x402)",
    "",
    ...x402EndpointMetadata().map((endpoint) =>
      `- ${endpoint.method.toUpperCase()} ${endpoint.path} — ${endpoint.price}: ${endpoint.description}`,
    ),
    "",
    "## Discovery",
    "",
    `- OpenAPI: ${publicUrl("/openapi.json")}`,
    "- Agent integration guide: https://github.com/rigoblock/agentic-operator/blob/main/AGENTS.md",
    `- x402 endpoint list: ${publicUrl("/.well-known/x402.json")}`,
    `- Tool catalog: ${publicUrl("/api/tools")}`,
    `- AI plugin manifest: ${publicUrl("/.well-known/ai-plugin.json")}`,
    `- Supported chains: ${publicUrl("/api/chains")}`,
    "",
    "Direct tool invocation is POST /api/tools?toolName={name}. Tool discovery is GET /api/tools. They are separate operations with separate prices.",
  ];
  return c.text(lines.join("\n"));
});

// sitemap.xml — lists canonical public URLs for crawlers and agents
app.get("/sitemap.xml", (c) => {
  c.header("content-type", "application/xml; charset=utf-8");
  return c.body(
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="https://www.sitemaps.org/schemas/sitemap/0.9">',
      "  <url>",
      `    <loc>${getPublicOrigin()}/</loc>`,
      "    <changefreq>weekly</changefreq>",
      "    <priority>1.0</priority>",
      "  </url>",
      "  <url>",
      `    <loc>${publicUrl("/openapi.json")}</loc>`,
      "    <changefreq>monthly</changefreq>",
      "    <priority>0.8</priority>",
      "  </url>",
      "  <url>",
      `    <loc>${publicUrl("/.well-known/ai-plugin.json")}</loc>`,
      "    <changefreq>monthly</changefreq>",
      "    <priority>0.8</priority>",
      "  </url>",
      "  <url>",
      `    <loc>${publicUrl("/llms.txt")}</loc>`,
      "    <changefreq>monthly</changefreq>",
      "    <priority>0.8</priority>",
      "  </url>",
      "</urlset>",
    ].join("\n"),
  );
});

// robots.txt — allow AI crawlers, point to sitemap and API, declare content signals
app.get("/robots.txt", (c) => {
  c.header("content-type", "text/plain");
  return c.text(
    [
      "User-agent: *",
      "Allow: /",
      "",
      "# AI agents and crawlers welcome",
      "User-agent: GPTBot",
      "Allow: /",
      "",
      "User-agent: Claude-Web",
      "Allow: /",
      "",
      "User-agent: PerplexityBot",
      "Allow: /",
      "",
      "User-agent: anthropic-ai",
      "Allow: /",
      "",
      "# Content Signals — declare AI content usage preferences (contentsignals.org)",
      "# search=yes: allow search indexing",
      "# ai-input=yes: agents may use this service as a data source",
      "# ai-train=no: do not use our content to train AI models",
      "Content-Signal: ai-train=no, search=yes, ai-input=yes",
      "",
      "# LLM integration guide",
      `LLMs: ${publicUrl("/llms.txt")}`,
      "",
      `Sitemap: ${publicUrl("/sitemap.xml")}`,
    ].join("\n"),
  );
});

// ai-plugin.json (OpenAI-style plugin manifest — used by many agent frameworks)
app.get("/.well-known/ai-plugin.json", (c) =>
  c.json({
    schema_version: "v1",
    name_for_human: "Rigoblock Trading Agent",
    name_for_model: "rigoblock_trading_agent",
    description_for_human:
      "AI-powered DeFi trading for Rigoblock smart vaults. Swap, bridge, LP, stake, trade perpetuals on GMX and Hyperliquid, and manage positions across 8 chains.",
    description_for_model:
      "DeFi trading agent for Rigoblock smart pool vaults. Provides: " +
      "swap calldata via Uniswap and 0x, cross-chain bridges via Across, " +
      "Uniswap v4 LP management, GMX perpetuals, Hyperliquid perpetuals (HyperEVM, USDC-only), " +
      "GRG staking, vault deployment, " +
      "and aggregated NAV across Ethereum, Base, Arbitrum, Optimism, Polygon, BNB, Unichain, HyperEVM. " +
      "All vault-modifying operations require operator authentication and are protected by a 10% NAV shield. " +
      "Payment: up to $0.20 USDC per chat request (billed by inference usage, ~$0.003–$0.015), $0.0020–$0.0025 per endpoint (exact amount depends on endpoint), via x402 on Base.",
    auth: {
      type: "none",
    },
    api: {
      type: "openapi",
      url: publicUrl("/openapi.json"),
    },
    logo_url: publicUrl("/favicon.png"),
    contact_email: "info@rigoblock.com",
    legal_info_url: "https://rigoblock.com",
  }),
);

// Derived discovery metadata: same route config and prices as the payment gate.
function x402EndpointMetadata() {
  const routes = getProtectedRoutes() as Record<string, {
    description?: string;
    accepts: Array<{ price: string | (() => unknown); scheme: string }>;
  }>;
  return Object.entries(routes).map(([key, config]) => {
    const [method, path] = key.split(" ");
    const accept = config.accepts[0];
    const price = typeof accept.price === "function" ? DEFAULT_TOOL_X402_PRICE : accept.price;
    return {
      method: method.toLowerCase(),
      path,
      price: accept.scheme === "upto"
        ? `up to ${price} (billed by actual usage)`
        : price,
      description: config.description || "",
    };
  });
}

// x402 discovery — machine-readable list of paid endpoints
app.get("/.well-known/x402.json", (c) =>
  c.json({
    version: 2,
    payTo: "0xA0F9C380ad1E1be09046319fd907335B2B452B37",
    network: "eip155:8453",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    assetName: "USDC",
    facilitator: "https://api.cdp.coinbase.com/platform/v2/x402",
    endpoints: x402EndpointMetadata(),
  }),
);

// api-catalog — RFC 9727 / RFC 9264 linkset format (Content-Type: application/linkset+json)
app.get("/.well-known/api-catalog", (c) => {
  c.header("content-type", "application/linkset+json");
  return c.json({
    linkset: [
      {
        anchor: getPublicOrigin(),
        "service-desc": [
          { href: publicUrl("/openapi.json"), type: "application/openapi+json" },
        ],
        "service-doc": [
          { href: "https://github.com/rigoblock/agentic-operator/blob/main/AGENTS.md" },
        ],
        describedby: [
          { href: publicUrl("/.well-known/ai-plugin.json"), type: "application/json" },
        ],
      },
      {
        anchor: publicUrl("/api/chat"),
        "service-desc": [
          { href: publicUrl("/openapi.json") },
        ],
        type: [{ href: publicUrl("/.well-known/x402.json") }],
      },
      {
        anchor: publicUrl("/api/quote"),
        "service-desc": [
          { href: publicUrl("/openapi.json") },
        ],
      },
      {
        anchor: publicUrl("/api/quote/uniswap"),
        "service-desc": [
          { href: publicUrl("/openapi.json") },
        ],
      },
      {
        anchor: publicUrl("/api/quote/0x"),
        "service-desc": [
          { href: publicUrl("/openapi.json") },
        ],
      },
      {
        anchor: publicUrl("/api/oracle/refresh"),
        "service-desc": [
          { href: publicUrl("/openapi.json") },
        ],
      },
      {
        anchor: publicUrl("/api/tools"),
        "service-desc": [
          { href: publicUrl("/openapi.json") },
        ],
        type: [{ href: publicUrl("/.well-known/x402.json") }],
      },
      {
        anchor: publicUrl("/api/delegation/execute"),
        "service-desc": [
          { href: publicUrl("/openapi.json") },
        ],
        type: [{ href: publicUrl("/.well-known/x402.json") }],
      },
    ],
  });
});

// MCP Server Card — minimal card for MCP-compatible agent discovery
app.get("/.well-known/mcp/server-card.json", (c) =>
  c.json({
    serverInfo: {
      name: "Rigoblock Trading Agent",
      version: "0.7.0",
      description:
        "AI-powered DeFi trading for Rigoblock smart vaults. Swap, bridge, LP, stake, trade perpetuals on GMX and Hyperliquid, and manage positions across 8 chains.",
    },
    transport: {
      endpoint: publicUrl("/api/chat"),
      protocol: "http",
    },
    capabilities: ["tools"],
    tools: {
      listEndpoint: publicUrl("/api/tools"),
      description: "GET /api/tools returns full OpenAI-compatible function schemas for every available tool",
    },
    payment: {
      scheme: "x402",
      network: "eip155:8453",
      price: "$0.0020–$0.0025 USDC per exact-scheme request; /api/chat up to $0.10 billed by usage via x402 upto scheme",
    },
  }),
);

// Dedicated machine-readable tool schema endpoint — alias of GET /api/tools for agents
// that probe /.well-known/ for structured capability manifests.
app.get("/.well-known/tools.json", async (c) => {
  const internalRes = await app.fetch(
    new Request(publicUrl("/api/tools"), {
      headers: c.req.raw.headers,
    }),
    c.env,
    c.executionCtx,
  );
  return internalRes;
});

// OAuth Protected Resource metadata (RFC 9728) — describes how to authenticate.
// Note: this service uses x402 (USDC micropayments) instead of OAuth bearer tokens.
// This stub exists for agent compatibility frameworks that probe /.well-known/oauth-protected-resource.
app.get("/.well-known/oauth-protected-resource", (c) =>
  c.json({
    resource: getPublicOrigin(),
    authorization_servers: [],
    bearer_methods_supported: [],
    resource_documentation: publicUrl("/.well-known/ai-plugin.json"),
    resource_policy_uri: publicUrl("/.well-known/x402.json"),
    x402: {
      description:
        "This resource uses x402 micropayments (USDC on Base) instead of OAuth bearer tokens.",
      discovery_url: publicUrl("/.well-known/x402.json"),
    },
  }),
);

// OAuth 2.0 Authorization Server Metadata (RFC 8414) — discovery stub for agent frameworks.
// This service does NOT use OAuth bearer tokens; it uses x402 micropayments.
// Returning a valid RFC 8414 document prevents 404s from confusing agent frameworks
// that probe this endpoint before deciding how to authenticate. The document
// accurately describes the available grant types (none, since payment is via x402).
app.get("/.well-known/oauth-authorization-server", (c) =>
  c.json({
    issuer: getPublicOrigin(),
    authorization_endpoint: publicUrl("/.well-known/oauth-authorization-server"),
    token_endpoint: publicUrl("/.well-known/oauth-authorization-server"),
    jwks_uri: publicUrl("/.well-known/oauth-authorization-server"),
    grant_types_supported: [],
    response_types_supported: [],
    token_endpoint_auth_methods_supported: [],
    scopes_supported: [],
    x402: {
      description:
        "This service uses x402 micropayments (USDC on Base) instead of OAuth. " +
        "See /.well-known/x402.json for endpoint pricing and payment instructions.",
      discovery_url: publicUrl("/.well-known/x402.json"),
    },
  }),
);

// OpenID Connect Discovery (OIDC Core 1.0 §4) — discovery stub for agent frameworks.
// Same rationale as oauth-authorization-server above: valid JSON prevents 404 confusion.
app.get("/.well-known/openid-configuration", (c) =>
  c.json({
    issuer: getPublicOrigin(),
    authorization_endpoint: publicUrl("/.well-known/openid-configuration"),
    token_endpoint: publicUrl("/.well-known/openid-configuration"),
    jwks_uri: publicUrl("/.well-known/openid-configuration"),
    response_types_supported: [],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: [],
    grant_types_supported: [],
    x402: {
      description:
        "This service uses x402 micropayments (USDC on Base) instead of OpenID Connect. " +
        "See /.well-known/x402.json for endpoint pricing and payment instructions.",
      discovery_url: publicUrl("/.well-known/x402.json"),
    },
  }),
);

app.get("/openapi.json", async (c) => {
  const response = await c.env.ASSETS.fetch(c.req.raw);
  const body = await response.text();
  const headers = new Headers(response.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(body.replaceAll(DEFAULT_PUBLIC_ORIGIN, getPublicOrigin()), {
    status: response.status,
    headers,
  });
});

// Catch-all: serve static assets via the ASSETS binding with CSP headers.
// This ensures every response (HTML, JS, CSS, images) gets a proper CSP.
app.get("*", async (c) => {
  const response = await c.env.ASSETS.fetch(c.req.raw);
  const headers = new Headers(response.headers);
  headers.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; font-src 'self';"
  );
  return new Response(response.body, { status: response.status, headers });
});

export { app };

export default {
  fetch: app.fetch,
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ) {
    const configError = validateEnvironmentConfig(env);
    if (configError) throw new Error(configError);
    // Re-register the Telegram webhook every cron run so it stays in sync with
    // the current CDP_WALLET_SECRET. This self-heals broken webhook registrations
    // without any manual operator action.
    const telegramRefresh = env.TELEGRAM_BOT_TOKEN
      ? (async () => {
          const secret = await getWebhookSecret(env);
          return ensureWebhookRegistered(env.TELEGRAM_BOT_TOKEN!, env.TELEGRAM_WEBHOOK_URL!, secret);
        })().catch(err => console.warn("[cron] Telegram webhook refresh failed:", err))
      : Promise.resolve();

    ctx.waitUntil(Promise.all([
      withEnv(env, () => runAllSkills(env)),
      telegramRefresh,
    ]));
  },
};
