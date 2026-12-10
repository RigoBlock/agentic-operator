/**
 * Telegram webhook diagnostics and registration.
 *
 * Run with every required environment value loaded, for example:
 *   source <(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' .dev.vars | sed 's/^/export /') && npx tsx scripts/setup-telegram.ts
 *
 * Add --check for read-only diagnostics. Registration drops stale pending updates
 * to reset Telegram's retry backoff after delivery failures.
 */

import { getMissingConfig, REQUIRED_SECRETS } from "../src/services/requiredConfig.js";

const REQUIRED_SETUP_CONFIG = [...REQUIRED_SECRETS, "TELEGRAM_WEBHOOK_URL"] as const;
const missing = getMissingConfig(process.env, REQUIRED_SETUP_CONFIG);
if (missing.length > 0) {
  console.error(`Missing required environment configuration: ${missing.join(", ")}.`);
  console.error("Load every value from .dev.vars before running Telegram setup.");
  process.exit(1);
}

const TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET!;
const WEBHOOK_URL = process.env.TELEGRAM_WEBHOOK_URL!;
const CHECK_ONLY = process.argv.includes("--check");

async function main() {
  console.log(`\n${CHECK_ONLY ? "Checking" : "Registering"} Telegram webhook`);
  console.log(`  Webhook URL: ${WEBHOOK_URL}`);

  const infoRes = await fetch(`https://api.telegram.org/bot${TOKEN}/getWebhookInfo`);
  const info = await infoRes.json() as any;
  if (!info.ok) throw new Error(`Telegram getWebhookInfo failed: ${info.description || "unknown error"}`);

  const pendingCount = info.result.pending_update_count || 0;
  console.log(`\nCurrent webhook: ${info.result.url || "(none)"}`);
  if (pendingCount > 0) console.log(`  Pending updates: ${pendingCount}`);
  if (info.result.last_error_message) console.warn(`  Last error: ${info.result.last_error_message}`);
  if (CHECK_ONLY) return;

  console.log(`\nResetting webhook (drops ${pendingCount} stale pending updates to clear Telegram backoff)...`);
  const deleteRes = await fetch(`https://api.telegram.org/bot${TOKEN}/deleteWebhook?drop_pending_updates=true`);
  const deleteResult = await deleteRes.json() as any;
  if (!deleteResult.ok) throw new Error(`Telegram deleteWebhook failed: ${deleteResult.description || "unknown error"}`);

  const setRes = await fetch(`https://api.telegram.org/bot${TOKEN}/setWebhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: WEBHOOK_URL,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query"],
      max_connections: 40,
    }),
  });
  const result = await setRes.json() as any;
  if (!result.ok) throw new Error(`Telegram setWebhook failed: ${result.description || "unknown error"}`);

  const verifyRes = await fetch(`https://api.telegram.org/bot${TOKEN}/getWebhookInfo`);
  const verify = await verifyRes.json() as any;
  if (!verify.ok || verify.result.url !== WEBHOOK_URL) {
    throw new Error("Telegram webhook verification failed after registration");
  }
  console.log(`\n✓ Verified webhook: ${verify.result.url}`);
  if (verify.result.last_error_message) {
    console.warn(`  Previous error: ${verify.result.last_error_message}`);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
