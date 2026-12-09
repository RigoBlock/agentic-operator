/**
 * Chat route — POST /api/chat
 *
 * Receives conversation messages + vault context from the frontend,
 * processes through LLM with tool calling, and returns the agent's
 * response.
 *
 * Execution modes:
 *   - "manual" (default): Returns unsigned transaction for operator to sign
 *   - "delegated": Agent wallet executes directly on the vault after
 *     operator confirms the trade details (vault checks delegation mapping)
 */

import { Hono, type Context } from "hono";
import type { Env, AppVariables, ChatRequest, ChatResponse, RequestContext, ExecutionMode } from "../types.js";
import { runThinkChat } from "../agent/chatTurn.js";
import { DELEGATED_EXECUTION_X402_PRICE } from "../llm/tools.js";
import { estimateInferenceCost } from "../services/inferenceCost.js";
import { verifyOperatorRequestAuth, verifyOperatorOwnership, AuthError } from "../services/auth.js";
import { SETTLEMENT_OVERRIDES_HEADER } from "@x402/core/server";

import { sanitizeError } from "../config.js";
import { formatOutcomesMarkdown, executeStoredSimulation } from "../services/execution.js";
import { ExecutionError } from "../services/executionError.js";
import type { Address } from "viem";

const chat = new Hono<{ Bindings: Env; Variables: AppVariables }>();

/**
 * Shared auth gate for POST /api/chat.
 * Returns the verified operator address and a boolean indicating whether the
 * caller has proven ownership of the request's vault.
 *
 * Two proof paths are accepted:
 *   1. Body auth: operatorAddress + authSignature + authTimestamp for the
 *      specific vaultAddress in the body.
 *   2. Header auth: X-Operator-Address + X-Auth-Signature + X-Auth-Timestamp
 *      verified by the x402 middleware. The middleware only checks that the
 *      signature is valid for the header address; ownership of the request's
 *      vaultAddress must still be verified here.
 *
 * A valid x402 payment alone (external agent) does NOT grant operatorVerified.
 */
async function authenticateChatOperator(
  c: Context<{ Bindings: Env; Variables: AppVariables }>,
  body: {
    operatorAddress?: string;
    authSignature?: string;
    authTimestamp?: number;
    vaultAddress?: string;
    chainId: number;
  },
): Promise<{ operatorVerified: boolean; operatorAddress?: string }> {
  const hasBodyAuth = !!(body.operatorAddress && body.authSignature && body.authTimestamp);
  const headerAuth = c.get("operatorAuth");
  // The zero address signals "no pool yet" (pool deployment flow). Treat it as
  // NO vault: no ownership check can succeed against it, and the documented
  // intent for vault-less chats is read-only/deploy mode without operatorVerified.
  const ZERO_VAULT = "0x0000000000000000000000000000000000000000";
  const effectiveVault =
    body.vaultAddress && body.vaultAddress.toLowerCase() !== ZERO_VAULT
      ? body.vaultAddress
      : undefined;

  if (headerAuth?.viaSession) {
    // Middleware authenticated this request via a session token (no signature
    // to re-verify — the middleware is the credential gate). Prove ownership
    // of the request vault for the session's address, if a vault was given.
    if (effectiveVault) {
      await verifyOperatorOwnership({
        operatorAddress: headerAuth.address,
        vaultAddress: effectiveVault,
        preferredChainId: body.chainId,
      });
    }
    return { operatorVerified: true, operatorAddress: headerAuth.address };
  }

  if (hasBodyAuth) {
    await verifyOperatorRequestAuth(c, {
      operatorAddress: body.operatorAddress || "",
      vaultAddress: effectiveVault,
      authSignature: body.authSignature || "",
      authTimestamp: body.authTimestamp || 0,
      preferredChainId: body.chainId,
    });
    return { operatorVerified: true, operatorAddress: body.operatorAddress };
  }

  if (headerAuth && effectiveVault) {
    await verifyOperatorRequestAuth(c, {
      operatorAddress: headerAuth.address,
      vaultAddress: effectiveVault,
      authSignature: headerAuth.signature,
      authTimestamp: headerAuth.timestamp,
      preferredChainId: body.chainId,
    });
    return { operatorVerified: true, operatorAddress: headerAuth.address };
  }

  // Valid header auth but no vault supplied, or x402-paid external agent.
  // Expose the verified header address (if any) for identity, but do NOT grant
  // operatorVerified without an ownership check.
  return {
    operatorVerified: false,
    operatorAddress: headerAuth?.address ?? body.operatorAddress,
  };
}

chat.post("/", async (c) => {
  try {
    const body = await c.req.json<ChatRequest>();

    if (!body.messages || !Array.isArray(body.messages)) {
      return c.json({ error: "messages array is required" }, 400);
    }
    if (!body.chainId) {
      return c.json({ error: "chainId is required" }, 400);
    }
    // vaultAddress is optional — zero address signals "no vault yet" (pool deployment flow)
    const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
    const resolvedVaultAddress: Address = (body.vaultAddress || ZERO_ADDRESS) as Address;

    // ── Stored-operation confirmation shortcut ──
    // If the frontend sends an operationId, execute the stored simulation directly
    // without re-running the LLM. This prevents prompt-injection attacks from
    // altering calldata between review and execution.
    if (body.operationId) {
      if (!body.vaultAddress) {
        return c.json({ error: "vaultAddress is required to confirm a stored operation" }, 400);
      }
      const { operatorVerified, operatorAddress: confirmedOperatorAddress } = await authenticateChatOperator(c, body);
      if (!operatorVerified || !confirmedOperatorAddress) {
        throw new AuthError("Wallet not connected. Connect your wallet and sign to authenticate.", 401);
      }
      try {
        const requestEnv: Env = { ...c.env, requestCache: new Map() };
        const outcomes = await executeStoredSimulation(
          requestEnv,
          body.operationId,
          body.vaultAddress,
          confirmedOperatorAddress,
          requestEnv.requestCache,
        );
        const results = outcomes.filter((o) => o.result).map((o) => o.result!);
        const hasFallback = outcomes.some((o) => o.fallbackToManual);
        const response: ChatResponse = { reply: formatOutcomesMarkdown(outcomes), fallbackToManual: hasFallback || undefined };
        if (results.length === 1) {
          response.executionResult = results[0];
        } else if (results.length > 1) {
          response.executionResults = results;
        }
        if (c.get("x402Paid")) {
          c.header(SETTLEMENT_OVERRIDES_HEADER, JSON.stringify({ amount: DELEGATED_EXECUTION_X402_PRICE }));
        }
        return c.json(response);
      } catch (err) {
        if (err instanceof AuthError) {
          return c.json({ error: err.message }, err.status as 401 | 403);
        }
        console.error("[chat] Confirm error:", err);
        const message = sanitizeError(err instanceof Error ? err.message : "Internal error");
        if (err instanceof ExecutionError) {
          return c.json({ error: message, code: err.code, fallbackToManual: err.fallbackToManual }, 500);
        }
        return c.json({ error: message }, 500);
      }
    }

    // ── Auth gate ──
    // x402 payment is the API access fee; operator auth is vault authorization.
    // A verified operator uses Think's internal x402 billing, which still charges.
    // A caller-supplied provider key pays for inference directly instead.
    //
    //   x402 + no operator auth              → manual mode (unsigned tx data)
    //   x402 + operator auth (owner)         → manual or delegated
    //   no x402 and no verified operator     → 401
    //
    // Delegated execution and vault-tx tool execution ALWAYS require proven vault
    // ownership (operatorVerified).
    const { operatorVerified, operatorAddress: verifiedOperatorAddress } = await authenticateChatOperator(c, body);

    const hasVerifiedIdentity = operatorVerified || !!c.get("x402Paid");
    if (!hasVerifiedIdentity) {
      throw new AuthError("Wallet not connected. Connect your wallet and sign to authenticate.", 401);
    }

    // ── Resolve execution mode ──
    // Delegated execution REQUIRES proven vault ownership. No exceptions.
    // Per-chain delegation is checked at execution time (/api/delegation/execute),
    // NOT here. This allows multi-chain swaps where the current chain may not have
    // delegation but the target swap chains do.
    const requestedMode: ExecutionMode = body.executionMode || "manual";
    let executionMode: ExecutionMode = "manual";
    if (requestedMode === "delegated") {
      if (!operatorVerified) {
        // No auth = no delegation. This is a hard security boundary.
        // Intentionally no console.warn in prod; the response makes the state clear.
      } else {
        // Operator verified — accept delegated mode.
        // Per-chain delegation check happens at execution time in /api/delegation/execute.
        executionMode = "delegated";
      }
    }

    // Filter to valid messages and enforce per-message length limit (8 KB).
    // Prevents context flooding and excessively expensive LLM calls.
    const MAX_MSG_CHARS = 8_000;
    const allMessages = body.messages.filter(
      (m) => m.role && m.content && typeof m.content === "string",
    );

    const oversized = allMessages.find((m) => (m.content as string).length > MAX_MSG_CHARS);
    if (oversized) {
      return c.json({ error: `Message too long (max ${MAX_MSG_CHARS} characters per message).` }, 400);
    }

    if (allMessages.length === 0) {
      return c.json({ error: "No valid messages provided" }, 400);
    }

    const isBrowserRequest = c.get("operatorAuthVerified") ?? false;

    const ctx: RequestContext = {
      vaultAddress: resolvedVaultAddress,
      chainId: body.chainId,
      operatorAddress: (verifiedOperatorAddress ?? body.operatorAddress) as Address | undefined,
      operatorVerified,
      isBrowserRequest,
      executionMode,
      aiApiKey: body.aiApiKey,
      aiModel: body.aiModel,
      aiBaseUrl: body.aiBaseUrl,
      contextDocs: body.contextDocs,
      slippageBps: body.slippageBps,
      inferenceDailyLimitUsd: body.inferenceDailyLimitUsd,
    };

    // Request-scoped cache for the pre-swap NAV read so it is reused across
    // calldata-build and broadcast in a single delegated+confirmed transaction.
    const requestEnv: Env = { ...c.env, requestCache: new Map() };
    const externallyPaid = !!c.get("x402Paid");
    const response = await runThinkChat(
      requestEnv,
      allMessages,
      ctx,
      body.conversationId,
      externallyPaid,
      body.confirmExecution,
    );

    if (externallyPaid) {
      const amount = estimateInferenceCost(allMessages, response, !body.aiApiKey);
      c.header(SETTLEMENT_OVERRIDES_HEADER, JSON.stringify({ amount }));
    }

    return c.json(response);
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    console.error("[chat] Error:", err);
    const message = sanitizeError(err instanceof Error ? err.message : "Internal error");
    return c.json({ error: message }, 500);
  }
});

export { chat };
