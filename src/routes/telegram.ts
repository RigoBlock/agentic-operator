import { Hono, type Context } from "hono";
import type { Address } from "viem";
import type { AppVariables, Env } from "../types.js";
import {
  setWebhook,
  getWebhookSecret,
  sendMessage,
  answerCallbackQuery,
  clearReplyMarkup,
  escapeHtml,
  markdownToTelegramHtml,
} from "../services/telegram.js";
import { createPairingCode, getTelegramUser, verifyPairingCode } from "../services/telegramPairing.js";
import { cancelPendingOperation } from "../services/pendingOperation.js";
import { executeStoredSimulation, formatOutcomesMarkdown } from "../services/execution.js";
import { signBillingPayment } from "../services/billing.js";
import { settleInternalX402Payment, verifyInternalX402Payment } from "../middleware/x402.js";
import { DELEGATED_EXECUTION_X402_PRICE } from "../llm/tools.js";
import { SETTLEMENT_OVERRIDES_HEADER } from "@x402/core/server";
import { verifyOperatorOwnership, verifyOperatorRequestAuth, AuthError } from "../services/auth.js";
import { sanitizeError } from "../config.js";
import {
  handle_disable_nav_shield,
  handle_enable_nav_shield,
  handle_enable_swap_shield,
  handle_set_nav_shield_threshold,
  handle_set_swap_shield_tolerance,
} from "../llm/handlers/settings.js";

const telegram = new Hono<{ Bindings: Env; Variables: AppVariables }>();

export async function handleTelegramPairing(
  c: Context<{ Bindings: Env; Variables: AppVariables }>,
): Promise<Response | null> {
  const update = await c.req.raw.clone().json<{
    message?: { text?: string; chat: { id: number }; from?: { id: number; username?: string } };
  }>().catch(() => null);
  const message = update?.message;
  const text = message?.text?.trim();
  const command = text?.match(/^\/(start|pair|swapshield|navshield)(?:@\w+)?(?:\s|$)/i)?.[1].toLowerCase();
  if (!message || !message.from || !command) return null;
  const secret = getWebhookSecret(c.env);
  if (c.req.header("x-telegram-bot-api-secret-token") !== secret) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  if (command === "swapshield" || command === "navshield") {
    const user = await getTelegramUser(c.env.KV, message.from.id);
    const vault = user?.vaults[user.activeVaultIndex];
    const operatorAddress = vault?.operatorAddress || user?.operatorAddress;
    let responseText: string;
    if (!vault || !operatorAddress) {
      responseText = "Pair a vault from the Rigoblock web app before using Telegram.";
    } else {
      const value = text!.replace(/^\/(?:swapshield|navshield)(?:@\w+)?\s*/i, "").trim().toLowerCase();
      try {
        await verifyOperatorOwnership({
          operatorAddress,
          vaultAddress: vault.address,
          preferredChainId: vault.chainId,
        });
        const context = {
          vaultAddress: vault.address,
          chainId: vault.chainId,
          operatorAddress,
          operatorVerified: true as const,
          isBrowserRequest: false,
          executionMode: "delegated" as const,
        };
        const result = command === "swapshield"
          ? value === "reset"
            ? await handle_enable_swap_shield(c.env, context, {}, "enable_swap_shield")
            : await handle_set_swap_shield_tolerance(c.env, context, { tolerance: value }, "set_swap_shield_tolerance")
          : value === "reset"
            ? await handle_enable_nav_shield(c.env, context, {}, "enable_nav_shield")
            : value === "disable"
              ? await handle_disable_nav_shield(c.env, context, {}, "disable_nav_shield")
              : await handle_set_nav_shield_threshold(c.env, context, { threshold: value }, "set_nav_shield_threshold");
        responseText = result.message;
      } catch (error) {
        responseText = sanitizeError(error instanceof Error ? error.message : "Internal error");
      }
    }
    await sendMessage(c.env.TELEGRAM_BOT_TOKEN!, message.chat.id, escapeHtml(responseText));
    return c.json({ ok: true });
  }
  const code = text!.match(/^\/(?:start|pair)(?:@\w+)?\s+([A-Z0-9]{6})(?:\s|$)/i)?.[1];
  let responseText: string;
  if (code) {
    const result = await verifyPairingCode(c.env.KV, code, message.from.id, message.from.username);
    responseText = result.message;
  } else {
    const user = await getTelegramUser(c.env.KV, message.from.id);
    const vault = user?.vaults[user.activeVaultIndex];
    responseText = vault
      ? `✅ Telegram is linked. Active vault: "${vault.name}".`
      : "Telegram is not linked. Generate a pairing code in Rigoblock Settings and open the provided link.";
  }
  await sendMessage(c.env.TELEGRAM_BOT_TOKEN!, message.chat.id, escapeHtml(responseText));
  return c.json({ ok: true });
}

export async function handleTelegramAction(
  c: Context<{ Bindings: Env; Variables: AppVariables }>,
): Promise<Response | null> {
  const update = await c.req.raw.clone().json<{
    callback_query?: {
      id: string;
      data?: string;
      from: { id: number };
      message?: { chat: { id: number }; message_id: number };
    };
  }>().catch(() => null);
  const query = update?.callback_query;
  if (!query) return null;
  if (c.req.header("x-telegram-bot-api-secret-token") !== getWebhookSecret(c.env)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const [action, operationId] = query.data?.split(":") ?? [];
  if (!query.message || !operationId || (action !== "exec" && action !== "cancel")) {
    return c.json({ error: "Unknown transaction action" }, 400);
  }

  const token = c.env.TELEGRAM_BOT_TOKEN!;
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  await answerCallbackQuery(token, query.id);
  if (action === "exec") {
    await clearReplyMarkup(token, chatId, messageId);
    await sendMessage(token, chatId, "⏳ Broadcasting transaction…");
  }
  try {
    const user = await getTelegramUser(c.env.KV, query.from.id);
    const vault = user?.vaults[user.activeVaultIndex];
    if (!user || !vault) throw new Error("Pair a vault from the Rigoblock web app before using Telegram.");
    if (action === "cancel") {
      await cancelPendingOperation(c.env, operationId);
      await clearReplyMarkup(token, chatId, messageId);
      await sendMessage(token, chatId, "❌ Transaction cancelled.");
      return c.json({ ok: true });
    }
    const operatorAddress = vault.operatorAddress || user.operatorAddress;
    await verifyOperatorOwnership({
      operatorAddress,
      vaultAddress: vault.address,
      preferredChainId: vault.chainId,
    });
    const env: Env = { ...c.env, requestCache: new Map() };
    const outcomes = await executeStoredSimulation(
      env,
      operationId,
      vault.address,
      vault.operatorAddress || user.operatorAddress,
      env.requestCache,
    );
    const { paymentSignature } = await signBillingPayment(env, operatorAddress, "POST", "/api/delegation/execute");
    const payment = await verifyInternalX402Payment(env, "POST", "/api/delegation/execute", paymentSignature);
    await settleInternalX402Payment(env, payment, {
      [SETTLEMENT_OVERRIDES_HEADER]: JSON.stringify({ amount: DELEGATED_EXECUTION_X402_PRICE }),
    });
    await sendMessage(token, chatId, markdownToTelegramHtml(formatOutcomesMarkdown(outcomes)));
  } catch (error) {
    await sendMessage(token, chatId, escapeHtml(sanitizeError(error instanceof Error ? error.message : "Internal error")));
  }
  return c.json({ ok: true });
}

telegram.get("/bot-info", async (c) => {
  const username = c.env.TELEGRAM_BOT_USERNAME || "RigoVibeBot";
  return c.json({ username, url: `https://t.me/${username}` });
});

telegram.post("/pair", async (c) => {
  try {
    const body = await c.req.json<{
      operatorAddress: string;
      vaultAddress: string;
      vaultName: string;
      chainId: number;
      authSignature: string;
      authTimestamp: number;
    }>();

    await verifyOperatorRequestAuth(c, {
      operatorAddress: body.operatorAddress,
      vaultAddress: body.vaultAddress,
      authSignature: body.authSignature,
      authTimestamp: body.authTimestamp,
      preferredChainId: body.chainId,
    });

    if (c.env.TELEGRAM_BOT_TOKEN) {
      const webhookSecret = await getWebhookSecret(c.env);
      await setWebhook(c.env.TELEGRAM_BOT_TOKEN, c.env.TELEGRAM_WEBHOOK_URL!, webhookSecret);
    }

    const code = await createPairingCode(
      c.env.KV,
      body.operatorAddress as Address,
      body.vaultAddress as Address,
      body.vaultName,
      body.chainId,
    );

    return c.json({ code });
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    const msg = err instanceof Error ? err.message : "Internal error";
    return c.json({ error: sanitizeError(msg) }, 500);
  }
});

function verifyAdminSecret(c: Context<{ Bindings: Env; Variables: AppVariables }>): boolean {
  const secret = c.env.CDP_WALLET_SECRET;
  if (!secret) return false;
  const provided = c.req.query("secret") || c.req.header("x-admin-secret") || "";
  return provided === secret;
}

const setupHandler = async (c: Context<{ Bindings: Env; Variables: AppVariables }>) => {
  if (!verifyAdminSecret(c)) return c.json({ error: "Unauthorized" }, 401);

  const token = c.env.TELEGRAM_BOT_TOKEN;
  if (!token) return c.json({ error: "TELEGRAM_BOT_TOKEN not set" }, 400);

  const secret = await getWebhookSecret(c.env);
  await setWebhook(token, c.env.TELEGRAM_WEBHOOK_URL!, secret);
  return c.json({ ok: true, webhookUrl: c.env.TELEGRAM_WEBHOOK_URL });
};

telegram.post("/setup", setupHandler);

export { telegram };
