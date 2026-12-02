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
import type { Env, AppVariables, ChatRequest, ChatResponse, RequestContext, ExecutionMode, StreamEvent, ChatMessage } from "../types.js";
import { processChat } from "../llm/client.js";
import { getToolX402Price, DELEGATED_EXECUTION_X402_PRICE } from "../llm/tools.js";
import { verifyOperatorRequestAuth, verifyOperatorOwnership, AuthError } from "../services/auth.js";
import { SETTLEMENT_OVERRIDES_HEADER } from "@x402/core/server";

import { sanitizeError } from "../config.js";
import { formatOutcomesMarkdown, executeStoredSimulation } from "../services/execution.js";
import { ExecutionError } from "../services/executionError.js";
import { runTransactionFlow, type ExecutionHooks, type ExecutionModePreference } from "../services/transactionFlow.js";
import type { Address } from "viem";

/**
 * Estimate inference cost for x402 upto-scheme settlement.
 *
 * Deterministic no-LLM fast paths use the direct endpoint's fixed price:
 * quote $0.0020, oracle refresh $0.0023, tool menu $0.0024, other tools $0.0025.
 *
 * Preferred: actual token usage reported by the LLM provider (Moonshot returns
 * prompt/completion/cached-token counts, including reasoning tokens in the
 * completion count). Priced at Moonshot Kimi K3.1 Pro Highspeed rates:
 * $4.00/M uncached input, $0.20/M cached input, $20.00/M output — plus a ~25%
 * margin. Clamped to [$0.003, $0.20] — the min covers overhead and the max
 * must be <= the upto scheme's maxAmountRequired.
 *
 * Fallback: a simple char estimate (input chars / 4 ≈ tokens, output chars / 4
 * ≈ tokens) at the same rates, for user-provided providers that don't report
 * usage.
 *
 * Returns a dollar string like "$0.0047" for use in Settlement-Overrides header.
 */
export function estimateInferenceCost(
  inputMessages: ChatMessage[],
  response: ChatResponse,
): string {
  // Deterministic fast paths execute tools without any LLM call and use the
  // selected tool's direct-endpoint price. Most tools share the default price,
  // so the amount is not a reliable tool identifier; use toolCalls for telemetry.
  const toolName = response.toolCalls?.[0]?.name;
  if ((response.modelsUsed?.length ?? 0) === 0 && toolName) {
    return getToolX402Price(toolName);
  }

  let cost: number;
  if (response.usage) {
    const { inputTokens, cachedInputTokens, outputTokens } = response.usage;
    const uncachedInput = Math.max(0, inputTokens - cachedInputTokens);
    cost = ((uncachedInput * 4.0 + cachedInputTokens * 0.2 + outputTokens * 20.0) / 1_000_000) * 1.25;
  } else {
    const inputChars = inputMessages.reduce(
      (s, m) => s + (typeof m.content === "string" ? m.content.length : 0),
      0,
    );
    const outputChars =
      (response.reply?.length || 0) +
      (response.toolCalls?.reduce((s, tc) => s + JSON.stringify(tc).length, 0) || 0);

    const inputKTokens = inputChars / 4000;
    const outputKTokens = outputChars / 4000;
    cost = inputKTokens * 0.004 + outputKTokens * 0.02;
  }
  return `$${Math.max(0.003, Math.min(0.20, cost)).toFixed(4)}`;
}

const chat = new Hono<{ Bindings: Env; Variables: AppVariables }>();

/** Regex matching assistant messages that advertised a pending transaction. */
const PENDING_TX_MESSAGE_PATTERN = /🔔 .*ready\.|Tap ✅ Execute|Trade ready|Transaction ready|prepared.*awaiting confirmation|awaiting confirmation/i;

/**
 * Discard stale pending-transaction advertisements from the conversation history.
 * When a user sends a new request instead of confirming a previous one, the old
 * prepared transaction is no longer relevant. Replacing the last such assistant
 * turn prevents the model from asking "do you want the old or new one?" and from
 * reusing stale calldata.
 */
function sanitizePendingTransactionMessages(messages: ChatMessage[]): { messages: ChatMessage[]; staleTxNote?: string } {
  const result = [...messages];
  let staleTxNote: string | undefined;
  for (let i = result.length - 1; i >= 0; i--) {
    if (result[i].role === "assistant" && PENDING_TX_MESSAGE_PATTERN.test(result[i].content as string)) {
      result[i] = {
        ...result[i],
        content: "A transaction was prepared but not executed; it has been discarded because the user sent a new request.",
      };
      staleTxNote = "The user's previous prepared transaction has been discarded. Treat this as a fresh request.";
      break;
    }
  }
  return { messages: result, staleTxNote };
}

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
    // x402 payment = API access fee (external agents). Operator auth = vault authorization.
    // operatorAuthVerified = operator signature verified by x402 middleware (skips payment).
    //
    //   x402 + no operator auth              → manual mode (unsigned tx data)
    //   x402 + operator auth (owner)         → manual or delegated
    //   operatorAuthVerified + owner         → manual or delegated
    //   operatorAuthVerified + non-owner   → manual mode only (verified identity, but no
    //                                          ownership of this vault; delegated/operator-only
    //                                          tools are blocked downstream)
    //   no x402, no operatorAuth             → 401
    //
    // Delegated execution and vault-tx tool execution ALWAYS require proven vault
    // ownership (operatorVerified).
    const headerAuth = c.get("operatorAuth");
    const { operatorVerified, operatorAddress: verifiedOperatorAddress } = await authenticateChatOperator(c, body);

    const hasVerifiedIdentity = operatorVerified || !!headerAuth || !!c.get("x402Paid");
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

    // Keep only the last 10 messages to prevent context pollution.
    let messages = allMessages.slice(-10);

    // Discard any stale pending-transcription advertisement in the conversation
    // history. If the user sends a new request instead of confirming the previous
    // prepared transaction, the old quote is no longer relevant.
    const sanitized = sanitizePendingTransactionMessages(messages);
    messages = sanitized.messages;
    const contextDocs = sanitized.staleTxNote
      ? [...(body.contextDocs || []), sanitized.staleTxNote]
      : body.contextDocs;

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
      contextDocs,
      slippageBps: body.slippageBps,
    };

    // Request-scoped cache for the pre-swap NAV read so it is reused across
    // calldata-build and broadcast in a single delegated+confirmed transaction.
    const requestEnv: Env = { ...c.env, requestCache: new Map() };

    // ── SSE streaming mode (only when no x402 settlement is required) ──
    // Settlement-Overrides can only be computed AFTER processChat returns.
    // A stream sends its headers before that cost exists, so the facilitator
    // would otherwise settle the full upto ceiling. Paid requests therefore
    // use the standard JSON path below, which carries the exact charge.
    const wantsStream = body.stream && !c.get("x402Paid");
    if (wantsStream) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const send = (event: StreamEvent) => {
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
            } catch { /* stream closed */ }
          };

          try {
            send({ type: "status", message: "Processing..." });

            const response = await processChat(
              requestEnv, messages, ctx,
              undefined, // onToolResult
              send,      // onStreamEvent
            );

            // Delegated execution: use the unified TransactionFlow engine.
            if (executionMode === "delegated") {
              const txList = response.transactions?.length
                ? response.transactions
                : response.transaction ? [response.transaction] : [];
              if (txList.length > 0) {
                const flowResult = await runTransactionFlow(
                  requestEnv,
                  body.operatorAddress || "",
                  body.vaultAddress || "",
                  txList,
                  response.reply,
                  {
                    requestConfirmation: async (txs, ctx) => {
                      send({ type: "confirmation_required", transactions: txs, reply: ctx.reply, operationId: ctx.operationId });
                    },
                    onProgress: async (event) => {
                      if (event.type === "start") {
                        send({ type: "status", message: "Executing transactions..." });
                      }
                    },
                  },
                  body.confirmExecution
                    ? (txList.length === 1 ? "autonomous" : "confirm")
                    : undefined,
                  requestEnv.requestCache,
                );

                if (flowResult.kind === "executed") {
                  const outcomes = flowResult.outcomes!;
                  const results = outcomes.filter(o => o.result).map(o => o.result!);
                  const hasFallback = outcomes.some(o => o.fallbackToManual);
                  if (results.length === 1) {
                    response.executionResult = results[0];
                    if (!hasFallback && !results[0].reverted) {
                      response.transaction = undefined;
                      response.transactions = undefined;
                    }
                  } else if (results.length > 1) {
                    response.executionResults = results;
                    const allSuccess = results.every(r => r.confirmed && !r.reverted);
                    if (!hasFallback && allSuccess) {
                      response.transaction = undefined;
                      response.transactions = undefined;
                    }
                  }
                  response.reply = formatOutcomesMarkdown(outcomes);
                } else if (flowResult.kind === "pending_confirmation") {
                  if (flowResult.operationId) {
                    response.operationId = flowResult.operationId;
                  }
                  response.reply = flowResult.reply;
                }
              }
            }

            // Don't send reply as 'text' — that would overwrite the streaming plan block.
            // The reply is included in the 'done' event and rendered by handleChatResponse.
            send({ type: "done", response });
          } catch (err) {
            const message = sanitizeError(err instanceof Error ? err.message : "Internal error");
            send({ type: "done", response: { reply: `Error: ${message}` } });
          } finally {
            controller.close();
          }
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        },
      });
    }

    // ── Standard JSON response ──
    const response: ChatResponse = await processChat(requestEnv, messages, ctx);

    // ── Delegated execution: use the unified TransactionFlow engine ──
    // Handles both single (response.transaction) and multi (response.transactions).
    // The operator's autonomous/confirm preference is read from a unified KV key
    // shared with Telegram; `confirmExecution` in the body acts only as an explicit
    // override for external API callers. A multi-transaction response always requires
    // the stored-bundle confirmation so one natural-language request cannot silently
    // broadcast several transactions.
    if (executionMode === "delegated") {
      const txList = response.transactions && response.transactions.length > 0
        ? response.transactions
        : response.transaction
          ? [response.transaction]
          : [];

      if (txList.length > 0) {
        const flowResult = await runTransactionFlow(
          requestEnv,
          body.operatorAddress || "",
          body.vaultAddress || "",
          txList,
          response.reply,
          {
            // Confirm mode for web JSON: nothing to render here; the pending
            // transactions stay in the response and the frontend shows the UI.
            requestConfirmation: async () => { /* no-op */ },
          },
          body.confirmExecution
            ? (txList.length === 1 ? "autonomous" : "confirm")
            : undefined,
          requestEnv.requestCache,
        );

        if (flowResult.kind === "executed") {
          const outcomes = flowResult.outcomes!;
          const results = outcomes.filter(o => o.result).map(o => o.result!);
          const hasFallback = outcomes.some(o => o.fallbackToManual);

          if (results.length === 1) {
            response.executionResult = results[0];
            if (!hasFallback && !results[0].reverted) {
              response.transaction = undefined;
              response.transactions = undefined;
            }
          } else if (results.length > 1) {
            response.executionResults = results;
            const allSuccess = results.every(r => r.confirmed && !r.reverted);
            if (!hasFallback && allSuccess) {
              response.transaction = undefined;
              response.transactions = undefined;
            }
          }

          response.reply = formatOutcomesMarkdown(outcomes);
        } else if (flowResult.kind === "pending_confirmation") {
          if (flowResult.operationId) {
            response.operationId = flowResult.operationId;
          }
          response.reply = flowResult.reply;
        }
      }
    }

    // Set Settlement-Overrides so the facilitator charges the actual inference
    // cost instead of the $0.20 upto ceiling. Every paid request takes this
    // path; there is no browser-session payment exemption.
    if (c.get("x402Paid")) {
      c.header(SETTLEMENT_OVERRIDES_HEADER, JSON.stringify({ amount: estimateInferenceCost(messages, response) }));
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
