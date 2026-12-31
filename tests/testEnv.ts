import type { Env } from "../src/types.js";

export function createValidTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    PUBLIC_ORIGIN: "https://trader.rigoblock.com",
    TELEGRAM_WEBHOOK_URL: "https://trader.rigoblock.com/messengers/telegram/webhook",
    ALCHEMY_API_KEY: "test-alchemy-key",
    ALCHEMY_GAS_POLICY_ID: "test-gas-policy",
    ALCHEMY_GAS_WEBHOOK_SIGNING_KEY: "test-gas-webhook-signing-key",
    UNISWAP_API_KEY: "test-uniswap-key",
    ZEROX_API_KEY: "test-0x-key",
    CDP_API_KEY_ID: "test-cdp-key-id",
    CDP_API_KEY_SECRET: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    CDP_WALLET_SECRET: "test-cdp-wallet-secret",
    TELEGRAM_BOT_TOKEN: "test-telegram-bot-token",
    TELEGRAM_BOT_USERNAME: "RigoVibeBot",
    TELEGRAM_WEBHOOK_SECRET: "test-telegram-webhook-secret",
    KV: { get: async () => null } as unknown as KVNamespace,
    ASSETS: {} as Fetcher,
    AI: {} as Ai,
    OTLP: { ingest: async () => new Response(null, { status: 202 }) },
    RIGOBLOCK_AGENT: {} as Env["RIGOBLOCK_AGENT"],
    RIGOBLOCK_THINK: {} as Env["RIGOBLOCK_THINK"],
    PENDING_OPERATIONS: {} as DurableObjectNamespace,
    INFERENCE_BUDGET: {} as DurableObjectNamespace,
    ...overrides,
  };
}
