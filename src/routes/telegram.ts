import { Hono, type Context } from "hono";
import type { Address } from "viem";
import type { AppVariables, Env } from "../types.js";
import {
  setWebhook,
  getWebhookSecret,
  WEBHOOK_URL_KV_KEY,
} from "../services/telegram.js";
import {
  unlinkVault,
  createPairingCode,
  getTelegramUserIdByAddress,
} from "../services/telegramPairing.js";
import { verifyOperatorRequestAuth, AuthError } from "../services/auth.js";
import { sanitizeError } from "../config.js";

const telegram = new Hono<{ Bindings: Env; Variables: AppVariables }>();

telegram.get("/bot-info", async (c) => {
  const username = c.env.TELEGRAM_BOT_USERNAME || "RigoVibeBot";
  return c.json({ username, url: `https://t.me/${username}` });
});

telegram.post("/unpair", async (c) => {
  try {
    const body = await c.req.json<{
      operatorAddress: string;
      vaultAddress: string;
      authSignature: string;
      authTimestamp: number;
      chainId: number;
    }>();

    await verifyOperatorRequestAuth(c, {
      operatorAddress: body.operatorAddress,
      vaultAddress: body.vaultAddress,
      authSignature: body.authSignature,
      authTimestamp: body.authTimestamp,
      preferredChainId: body.chainId,
    });

    const tgUserId = await getTelegramUserIdByAddress(c.env.KV, body.operatorAddress as Address);
    if (!tgUserId) {
      return c.json({ error: "No Telegram account paired to this wallet" }, 404);
    }

    const removed = await unlinkVault(c.env.KV, tgUserId, body.vaultAddress);
    if (!removed) {
      return c.json({ error: "Vault not found in linked list" }, 404);
    }

    return c.json({ ok: true, message: "Vault unlinked from Telegram" });
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    const msg = err instanceof Error ? err.message : "Internal error";
    return c.json({ error: sanitizeError(msg) }, 500);
  }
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

  let urlOverride: string | undefined;
  if (c.req.method === "POST") {
    const body = await c.req.json<{ url?: string }>().catch(() => ({} as { url?: string }));
    urlOverride = body.url;
  } else {
    urlOverride = c.req.query("url");
  }
  const host = urlOverride || new URL(c.req.url).origin;
  const webhookUrl = `${host}/messengers/telegram/webhook`;

  const secret = await getWebhookSecret(c.env);
  await setWebhook(token, webhookUrl, secret);
  await c.env.KV.put(WEBHOOK_URL_KV_KEY, webhookUrl);
  return c.json({ ok: true, webhookUrl });
};

telegram.post("/setup", setupHandler);
telegram.get("/setup", setupHandler);

telegram.get("/debug", async (c) => {
  if (!verifyAdminSecret(c)) return c.json({ error: "Unauthorized" }, 401);

  const token = c.env.TELEGRAM_BOT_TOKEN;
  if (!token) return c.json({ error: "TELEGRAM_BOT_TOKEN not set" }, 400);

  const res = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
  const data = await res.json();
  return c.json(data);
});

export { telegram };
