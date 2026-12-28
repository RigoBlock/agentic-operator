export const REQUIRED_SECRETS = [
  "ALCHEMY_API_KEY",
  "ALCHEMY_GAS_POLICY_ID",
  "ALCHEMY_GAS_WEBHOOK_SIGNING_KEY",
  "UNISWAP_API_KEY",
  "ZEROX_API_KEY",
  "CDP_API_KEY_ID",
  "CDP_API_KEY_SECRET",
  "CDP_WALLET_SECRET",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_BOT_USERNAME",
  "TELEGRAM_WEBHOOK_SECRET",
] as const;

export const REQUIRED_BINDINGS = [
  "KV",
  "ASSETS",
  "AI",
  "RIGOBLOCK_AGENT",
  "RIGOBLOCK_THINK",
  "PENDING_OPERATIONS",
  "INFERENCE_BUDGET",
] as const;

export const REQUIRED_DEPLOYMENT_CONFIG = [
  "PUBLIC_ORIGIN",
  "TELEGRAM_WEBHOOK_URL",
  ...REQUIRED_SECRETS,
  ...REQUIRED_BINDINGS,
] as const;

export function getMissingConfig(env: object, keys: readonly string[]): string[] {
  return keys.filter((key) => {
    const value = (env as Record<string, unknown>)[key];
    return value == null || (typeof value === "string" && value.trim().length === 0);
  });
}
