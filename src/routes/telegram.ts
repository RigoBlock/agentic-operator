import { Hono, type Context } from "hono";
import type { Address } from "viem";
import type { AppVariables, Env } from "../types.js";
import {
  setWebhook,
  getWebhookSecret,
  WEBHOOK_URL_KV_KEY,
} from "../services/telegram.js";
import { createPairingCode, verifyPairingCode } from "../services/telegramPairing.js";
import { verifyOperatorRequestAuth, AuthError } from "../services/auth.js";
import { sanitizeError } from "../config.js";

const telegram = new Hono<{ Bindings: Env; Variables: AppVariables }>();

export async function handleTelegramPairing(
  c: Context<{ Bindings: Env; Variables: AppVariables }>,
): Promise<Response | null> {
  const update = await c.req.raw.clone().json<{
    message?: { text?: string; chat: { id: number }; from?: { id: number; username?: string } };
  }>().catch(() => null);
  const message = update?.message;
  const code = message?.text?.match(/^\/(?:start|pair)(?:@\w+)?\s+([A-Z0-9]{6})(?:\s|$)/i)?.[1];
  if (!message || !code || !message.from) return null;
  const secret = await getWebhookSecret(c.env);
  if (c.req.header("x-telegram-bot-api-secret-token") !== secret) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const result = await verifyPairingCode(
    c.env.KV,
    code,
    message.from.id,
    message.from.username,
  );
  await fetch(`https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: message.chat.id, text: result.message }),
  });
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

    const code = await createPairingCode(
      c.env.KV,
      body.operatorAddress as Address,
      body.vaultAddress as Address,
      body.vaultName,
      body.chainId,
    );

    if (c.env.TELEGRAM_BOT_TOKEN) {
      try {
        const webhookSecret = await getWebhookSecret(c.env);
        const webhookUrl = `${new URL(c.req.url).origin}/messengers/telegram/webhook`;
        await setWebhook(c.env.TELEGRAM_BOT_TOKEN, webhookUrl, webhookSecret);
        await c.env.KV.put(WEBHOOK_URL_KV_KEY, webhookUrl);
      } catch (err) {
        console.warn(`[telegram] Webhook registration failed on pair: ${err}`);
      }
    }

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

  const body = await c.req.json<{ url?: string }>().catch(() => ({} as { url?: string }));
  const host = body.url || new URL(c.req.url).origin;
  const webhookUrl = `${host}/messengers/telegram/webhook`;

  const secret = await getWebhookSecret(c.env);
  await setWebhook(token, webhookUrl, secret);
  await c.env.KV.put(WEBHOOK_URL_KV_KEY, webhookUrl);
  return c.json({ ok: true, webhookUrl });
};

telegram.post("/setup", setupHandler);

export { telegram };
