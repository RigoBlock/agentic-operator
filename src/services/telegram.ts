const API_BASE = "https://api.telegram.org/bot";
export const WEBHOOK_URL_KV_KEY = "tg-webhook-url";

async function callTg<T = unknown>(
  token: string,
  method: string,
  body: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(`${API_BASE}${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json() as { ok: boolean; result?: T; description?: string };
  if (!data.ok) throw new Error(`Telegram API ${method}: ${data.description || "unknown error"}`);
  return data.result as T;
}

export function sendMessage(
  token: string,
  chatId: number,
  text: string,
): Promise<unknown> {
  return callTg(token, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}

export function setWebhook(token: string, url: string, secret?: string): Promise<void> {
  return callTg(token, "setWebhook", {
    url,
    secret_token: secret,
    allowed_updates: ["message", "callback_query"],
    max_connections: 40,
  });
}

export async function deriveWebhookSecret(secret: string): Promise<string> {
  const data = new TextEncoder().encode(`tg-webhook-secret:${secret}`);
  const hash = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(hash);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  return Array.from(bytes.slice(0, 32), (byte) => chars[byte % chars.length]).join("");
}

export async function getWebhookSecret(env: {
  TELEGRAM_WEBHOOK_SECRET?: string;
  CDP_WALLET_SECRET?: string;
}): Promise<string | undefined> {
  return env.TELEGRAM_WEBHOOK_SECRET ||
    (env.CDP_WALLET_SECRET ? deriveWebhookSecret(env.CDP_WALLET_SECRET) : undefined);
}

export async function ensureWebhookRegistered(
  token: string,
  kv: KVNamespace,
  secret?: string,
): Promise<void> {
  const url = await kv.get(WEBHOOK_URL_KV_KEY);
  if (!url) return;
  try {
    await setWebhook(token, url, secret);
  } catch (error) {
    console.warn(`[telegram] Cron webhook refresh failed: ${error}`);
  }
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
