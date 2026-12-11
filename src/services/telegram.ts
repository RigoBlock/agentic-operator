const API_BASE = "https://api.telegram.org/bot";
export const TELEGRAM_AGENT_NAME = "telegram-v2";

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

export interface TelegramReplyMarkup {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

export function sendMessage(
  token: string,
  chatId: number,
  text: string,
  replyMarkup?: TelegramReplyMarkup,
): Promise<unknown> {
  return callTg(token, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

export function answerCallbackQuery(token: string, callbackQueryId: string): Promise<unknown> {
  return callTg(token, "answerCallbackQuery", { callback_query_id: callbackQueryId });
}

export function clearReplyMarkup(token: string, chatId: number, messageId: number): Promise<unknown> {
  return callTg(token, "editMessageReplyMarkup", {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: { inline_keyboard: [] },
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

export function getWebhookSecret(env: { TELEGRAM_WEBHOOK_SECRET?: string }): string | undefined {
  return env.TELEGRAM_WEBHOOK_SECRET;
}

export async function ensureWebhookRegistered(
  token: string,
  url: string,
  secret?: string,
): Promise<void> {
  try {
    await setWebhook(token, url, secret);
  } catch (error) {
    console.warn(`[telegram] Cron webhook refresh failed: ${error}`);
  }
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function markdownToTelegramHtml(text: string): string {
  const linkPattern = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let html = "";
  let offset = 0;
  for (const match of text.matchAll(linkPattern)) {
    const [markdown, label, url] = match;
    const index = match.index;
    html += escapeHtml(text.slice(offset, index));
    html += `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`;
    offset = index + markdown.length;
  }
  return html + escapeHtml(text.slice(offset));
}
