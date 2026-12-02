/**
 * HTTP Tool Endpoints — POST /api/tools?{toolName}
 *
 * Direct tool invocation without LLM. Returns structured JSON responses.
 * Useful for agents that want to call specific tools programmatically
 * without paying for LLM processing.
 *
 * Auth: Same model as /api/chat — x402 or browser auth.
 * Vault-modifying tools (build_vault_swap, etc.) require operator auth
 * for delegated execution. Read-only tools work with just x402.
 */

import { Hono } from "hono";
import type { Env, AppVariables, RequestContext, ExecutionMode, UnsignedTransaction } from "../types.js";
import { executeToolCall, TOOL_NAME_ALIASES, OPERATOR_VERIFIED_TOOLS } from "../llm/client.js";
import {
  executeStoredSimulation,
  formatOutcomesMarkdown,
} from "../services/execution.js";
import { prepareTransaction } from "../services/transactionPrepare.js";
import { runTransactionFlow } from "../services/transactionFlow.js";
import { TOOL_DEFINITIONS as BASE_TOOL_DEFINITIONS, getToolX402Price } from "../llm/tools.js";
import { getSkillTools } from "../skills/index.js";
import { verifyOperatorRequestAuth, verifyOperatorOwnership, AuthError } from "../services/auth.js";
import { sanitizeError } from "../config.js";
import type { Address } from "viem";

const tools = new Hono<{ Bindings: Env; Variables: AppVariables }>();

/** Tools that only read on-chain or off-chain data and do not produce transactions. */
const READONLY_TOOLS = new Set<string>([
  "get_swap_quote",
  "get_vault_info",
  "get_token_balance",
  "get_pool_info",
  "get_lp_positions",
  "gmx_get_positions",
  "gmx_get_markets",
  "hyperliquid_get_positions",
  "hyperliquid_get_markets",
  "hyperliquid_get_fills",
  "lighter_get_markets",
  "lighter_get_positions",
  "lighter_get_orders",
  "lighter_get_request_status",
  "check_delegation_status",
  "check_pending_tx",
  "get_crosschain_quote",
  "get_aggregated_nav",
  "get_rebalance_plan",
  "verify_bridge_arrival",
  "list_twap_orders",
  "list_nav_syncs",
  "list_strategies",
  "switch_chain",
  "get_tool_menu",
]);

function getToolCategory(name: string): string {
  if (name.startsWith("get_swap_quote") || name === "build_vault_swap") return "Spot Trading";
  if (name.startsWith("get_vault_info") || name === "get_token_balance" || name === "switch_chain") return "Vault Info";
  if (name.startsWith("gmx_")) return "GMX Perpetuals";
  if (name.startsWith("hyperliquid_")) return "Hyperliquid Perpetuals";
  if (name.startsWith("lighter_")) return "Lighter Perpetuals";
  if (name.startsWith("get_pool_info") || name.startsWith("add_liquidity") || name.startsWith("remove_liquidity") || name.startsWith("collect_lp_fees") || name.startsWith("burn_position") || name.startsWith("get_lp_positions") || name.startsWith("initialize_pool")) return "Uniswap v4 LP";
  if (name.startsWith("crosschain_") || name.startsWith("get_aggregated_nav") || name.startsWith("get_rebalance_plan") || name.startsWith("verify_bridge_arrival")) return "Cross-Chain";
  if (name.startsWith("grg_")) return "GRG Staking";
  if (name === "deploy_smart_pool" || name === "fund_pool" || name === "upgrade_pool" || name === "update_nav") return "Vault Management";
  if (name.startsWith("setup_delegation") || name.startsWith("revoke_delegation") || name.startsWith("check_delegation_status") || name === "check_pending_tx" || name.startsWith("revoke_selectors")) return "Delegation";
  if (name.startsWith("create_twap_") || name.startsWith("cancel_twap_") || name.startsWith("list_twap_")) return "TWAP Orders";
  if (name.startsWith("create_nav_sync") || name.startsWith("list_nav_syncs") || name.startsWith("cancel_nav_sync")) return "NAV Sync";
  if (name.startsWith("set_default_slippage") || name.startsWith("set_default_sync_tolerance") || name.startsWith("set_swap_shield_tolerance") || name.startsWith("enable_swap_shield")) return "Operator Settings";
  if (name.startsWith("refresh_oracle_feed")) return "Oracle";
  if (name.startsWith("list_strategies")) return "Strategy";
  if (name === "get_tool_menu") return "Tool Menu";
  return "Other";
}

// GET /api/tools — x402-gated tool discovery for autonomous agents.
// Returns the full catalog with schemas so agents know what each tool does
// and what arguments to pass. Requires x402 payment (exact scheme, $0.0024 USDC).
tools.get("/", async (c) => {
  // Local auth guard: if x402 middleware failed to initialize or payment was
  // skipped, require operator signature verification. This prevents the paid catalog from
  // becoming publicly accessible during a facilitator outage.
  const isOperatorAuth = c.get("operatorAuthVerified") ?? false;
  if (!c.get("x402Paid") && !isOperatorAuth) {
    return c.json({ error: "Authentication required" }, 401);
  }

  // Merge base tool definitions with skill tool definitions for a complete catalog.
  const allDefs = [...BASE_TOOL_DEFINITIONS, ...getSkillTools()];

  const toolCatalog = allDefs.map((def) => {
    const name = def.function.name;
    return {
      name,
      description: def.function.description,
      category: getToolCategory(name),
      parameters: def.function.parameters,
      requiresOperatorAuth: OPERATOR_VERIFIED_TOOLS.has(name),
      readOnly: READONLY_TOOLS.has(name),
      price: getToolX402Price(name),
    };
  });

  return c.json({
    description: "Rigoblock direct DeFi tool invocation. POST to /api/tools?toolName={name} with arguments object.",
    usage: "POST /api/tools?toolName={toolName}",
    price: "$0.0024 USDC per call (x402 exact scheme, eip155:8453)",
    toolCount: toolCatalog.length,
    tools: toolCatalog,
  });
});

tools.post("/", async (c) => {
  try {
    let body: {
      arguments?: Record<string, unknown>;
      vaultAddress?: string;
      chainId?: number;
      operatorAddress?: string;
      authSignature?: string;
      authTimestamp?: number;
      executionMode?: ExecutionMode;
      confirmExecution?: boolean;
      operationId?: string;
    };
    try {
      const parsedBody: unknown = await c.req.json();
      if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      body = parsedBody as typeof body;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (!body.chainId) {
      return c.json({ error: "chainId is required" }, 400);
    }

    const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
    const resolvedVaultAddress: Address = (body.vaultAddress || ZERO_ADDRESS) as Address;
    // The zero address signals "no pool yet" (pool deployment flow) — same
    // normalization as chat.ts: no ownership check can succeed against it, so
    // treat it as NO vault and rely on signature auth only.
    const effectiveVaultAddress =
      body.vaultAddress && body.vaultAddress.toLowerCase() !== ZERO_ADDRESS
        ? body.vaultAddress
        : "";

    // Auth gate — same model as chat.ts
    // operatorAuthVerified means a valid EIP-191 signature was supplied in headers,
    // but it does NOT prove ownership of the request's vaultAddress. We must still
    // call verifyOperatorRequestAuth with the verified header address and the request's
    // vaultAddress before granting operatorVerified.
    const hasBodyAuth = !!(body.operatorAddress && body.authSignature && body.authTimestamp);
    const headerAuth = c.get("operatorAuth");
    const isOperatorAuth = c.get("operatorAuthVerified") ?? false;
    let operatorVerified = false;
    let verifiedOperatorAddress: string | undefined;

    if (hasBodyAuth) {
      await verifyOperatorRequestAuth(c, {
        operatorAddress: body.operatorAddress || "",
        vaultAddress: effectiveVaultAddress,
        authSignature: body.authSignature || "",
        authTimestamp: body.authTimestamp || 0,
        preferredChainId: body.chainId,
      });
      operatorVerified = true;
      verifiedOperatorAddress = body.operatorAddress;
    } else if (headerAuth?.viaSession) {
      // Session-token auth (middleware-gated): no signature to re-verify —
      // prove ownership of the request vault for the session's address.
      await verifyOperatorOwnership({
        operatorAddress: headerAuth.address,
        vaultAddress: effectiveVaultAddress,
        preferredChainId: body.chainId,
      });
      operatorVerified = true;
      verifiedOperatorAddress = headerAuth.address;
    } else if (headerAuth && effectiveVaultAddress) {
      await verifyOperatorRequestAuth(c, {
        operatorAddress: headerAuth.address,
        vaultAddress: effectiveVaultAddress,
        authSignature: headerAuth.signature,
        authTimestamp: headerAuth.timestamp,
        preferredChainId: body.chainId,
      });
      operatorVerified = true;
      verifiedOperatorAddress = headerAuth.address;
    } else if (!c.get("x402Paid") && !isOperatorAuth) {
      throw new AuthError("Authentication required", 401);
    }

    // If we have a verified header identity but no ownership proof, expose the
    // address for tool context without granting operator privileges.
    if (!verifiedOperatorAddress) {
      verifiedOperatorAddress = headerAuth?.address ?? body.operatorAddress;
    }

    // ── Stored-operation confirmation shortcut ──
    // If the caller sends an operationId, execute the stored simulation directly
    // without re-running the tool. This prevents parameter/calldata drift between
    // build and broadcast.
    if (body.operationId) {
      if (!body.vaultAddress) {
        return c.json({ error: "vaultAddress is required to confirm a stored operation" }, 400);
      }
      if (!operatorVerified) {
        throw new AuthError("Authentication required", 401);
      }
      const requestEnv: Env = { ...c.env, requestCache: new Map() };
      const outcomes = await executeStoredSimulation(
        requestEnv,
        body.operationId,
        body.vaultAddress,
        verifiedOperatorAddress,
        requestEnv.requestCache,
      );
      const results = outcomes.filter((o) => o.result).map((o) => o.result!);
      const message = formatOutcomesMarkdown(outcomes);
      return c.json({
        tool: "confirm",
        message,
        executionResult: results.length === 1 ? results[0] : undefined,
        executionResults: results.length > 1 ? results : undefined,
      });
    }

    const toolName = c.req.query("toolName");
    if (!toolName) {
      return c.json({ error: "toolName query parameter is required" }, 400);
    }

    if (!body.arguments || typeof body.arguments !== "object") {
      return c.json({ error: "arguments object is required" }, 400);
    }

    // x402 agents (non-browser, no operator auth) are allowed to call vault-tx tools in manual mode.
    // They receive unsigned calldata and sign it themselves. executeToolCall enforces the per-tool
    // auth checks (OPERATOR_VERIFIED_TOOLS, browser gate) — no early rejection needed here.

    const executionMode: ExecutionMode =
      body.executionMode === "delegated" && operatorVerified ? "delegated" : "manual";

    const ctx: RequestContext = {
      vaultAddress: resolvedVaultAddress,
      chainId: body.chainId,
      operatorAddress: (verifiedOperatorAddress ?? body.operatorAddress) as Address | undefined,
      operatorVerified,
      isBrowserRequest: isOperatorAuth,
      executionMode,
    };

    const canonicalName = TOOL_NAME_ALIASES[toolName] ?? toolName;
    const result = await executeToolCall(c.env, ctx, toolName, body.arguments);

    // Finalize any produced transaction (gas + NAV shield) before returning or executing.
    if (result.transaction) {
      const { tx: finalizedTx, warning } = await prepareTransaction(c.env, ctx, result.transaction);
      result.transaction = finalizedTx;
      if (warning) result.message += "\n" + warning;
    }

    // ── Delegated execution ──
    // Uses the same TransactionFlow engine as chat and Telegram. confirmExecution=true
    // auto-executes; otherwise the executable bundle is stored server-side and an
    // operationId is returned for a follow-up POST with the same toolName and operationId.
    let operationId: string | undefined;
    if (executionMode === "delegated" && result.transaction) {
      const txList = [result.transaction];
      const flowResult = await runTransactionFlow(
        c.env,
        verifiedOperatorAddress || body.operatorAddress || "",
        resolvedVaultAddress,
        txList as UnsignedTransaction[],
        result.message,
        {
          requestConfirmation: async () => { /* no-op for direct tool response */ },
        },
        body.confirmExecution ? "autonomous" : undefined,
      );

      if (flowResult.kind === "executed") {
        const outcomes = flowResult.outcomes!;
        const results = outcomes.filter((o) => o.result).map((o) => o.result!);
        const hasFallback = outcomes.some((o) => o.fallbackToManual);
        if (results.length === 1) {
          result.executionResult = results[0];
          if (!hasFallback && !results[0].reverted) {
            result.transaction = undefined;
          }
        }
        result.message = formatOutcomesMarkdown(outcomes);
      } else if (flowResult.kind === "pending_confirmation") {
        operationId = flowResult.operationId;
      }
    }

    return c.json({
      tool: canonicalName,
      message: result.message,
      transaction: result.transaction,
      operationId,
      chainSwitch: result.chainSwitch,
      suggestions: result.suggestions,
      metadata: result.metadata,
      executionResult: result.executionResult,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    console.error(`[tools] Error:`, err);
    const message = sanitizeError(err instanceof Error ? err.message : "Internal error");
    return c.json({ error: message }, 500);
  }
});

export { tools };
