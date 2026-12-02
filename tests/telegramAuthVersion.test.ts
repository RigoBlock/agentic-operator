import { describe, expect, it } from "vitest";
import {
  getTelegramUser,
  getTelegramUserIdByAddress,
  saveTelegramUser,
} from "../src/services/telegramPairing.js";
import type { TelegramUser } from "../src/types.js";

const OPERATOR = "0x1111111111111111111111111111111111111111";
const VAULT = "0x2222222222222222222222222222222222222222";

function createMockKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function user(): TelegramUser {
  return {
    telegramUserId: 123,
    operatorAddress: OPERATOR,
    vaults: [{ address: VAULT, chainId: 8453, name: "Pool", operatorAddress: OPERATOR }],
    activeVaultIndex: 0,
    pairedAt: Date.now(),
  };
}

describe("Telegram auth v3 pairing boundary", () => {
  it("rejects pairings and reverse lookups created before v3", async () => {
    const kv = createMockKV();
    await kv.put("tg-user:123", JSON.stringify(user()));
    await kv.put(`tg-addr:${OPERATOR.toLowerCase()}`, "123");

    expect(await getTelegramUser(kv, 123)).toBeNull();
    expect(await getTelegramUserIdByAddress(kv, OPERATOR)).toBeNull();
  });

  it("marks newly saved pairings as v3", async () => {
    const kv = createMockKV();
    await saveTelegramUser(kv, user());
    await kv.put(`tg-addr:${OPERATOR.toLowerCase()}`, "123");

    expect((await getTelegramUser(kv, 123))?.authVersion).toBe(3);
    expect(await getTelegramUserIdByAddress(kv, OPERATOR)).toBe(123);
  });
});
