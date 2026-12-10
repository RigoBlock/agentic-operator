import type { Env } from "../src/types.js";

export function createValidTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    PUBLIC_ORIGIN: "https://trader.rigoblock.com",
    ALCHEMY_API_KEY: "test-alchemy-key",
    ALCHEMY_GAS_POLICY_ID: "test-gas-policy",
    UNISWAP_API_KEY: "test-uniswap-key",
    ZEROX_API_KEY: "test-0x-key",
    CDP_API_KEY_ID: "test-cdp-key-id",
    CDP_API_KEY_SECRET: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    CDP_WALLET_SECRET: "test-cdp-wallet-secret",
    KV: { get: async () => null } as unknown as KVNamespace,
    ASSETS: {} as Fetcher,
    AI: {} as Ai,
    RIGOBLOCK_AGENT: {} as Env["RIGOBLOCK_AGENT"],
    PENDING_OPERATIONS: {} as DurableObjectNamespace,
    INFERENCE_BUDGET: {} as DurableObjectNamespace,
    ...overrides,
  };
}
