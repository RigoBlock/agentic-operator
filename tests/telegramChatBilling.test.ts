import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const mocks = vi.hoisted(() => ({
  processChat: vi.fn(),
  prepareTelegramPayment: vi.fn(),
  settleTelegramPayment: vi.fn(),
  runTelegramPaid: vi.fn(),
  telegramPaymentErrorMessage: vi.fn(),
}));

vi.mock("../src/llm/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/llm/client.js")>();
  return { ...actual, processChat: mocks.processChat };
});

vi.mock("../src/services/telegramBilling.js", () => ({
  TelegramPaymentError: class TelegramPaymentError extends Error {},
  prepareTelegramPayment: mocks.prepareTelegramPayment,
  settleTelegramPayment: mocks.settleTelegramPayment,
  runTelegramPaid: mocks.runTelegramPaid,
  telegramPaymentErrorMessage: mocks.telegramPaymentErrorMessage,
}));

const sentMessages: string[] = [];
vi.mock("../src/services/telegram.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/telegram.js")>();
  return {
    ...actual,
    sendMessage: vi.fn(async (_token: string, _chatId: number, text: string) => {
      sentMessages.push(text);
      return { message_id: sentMessages.length, chat: { id: 789, type: "private" }, date: Date.now() } as any;
    }),
    sendChatAction: vi.fn(async () => {}),
    editMessageText: vi.fn(async () => {}),
    deleteMessage: vi.fn(async () => {}),
    getWebhookSecret: vi.fn(async () => "test-secret"),
  };
});

import { telegram } from "../src/routes/telegram.js";
import { TelegramPaymentError } from "../src/services/telegramBilling.js";

const OPERATOR = "0xA0F9C380ad1E1be09046319fd907335B2B452B37";
const VAULT = "0x1234567890123456789012345678901234567890";

function createMockKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string, type?: string) => {
      const value = store.get(key);
      if (!value) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    put: async (key: string, value: string) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
    list: async (options?: { prefix?: string }) => ({
      keys: [...store.keys()].filter(key => key.startsWith(options?.prefix || "")).map(name => ({ name })),
      list_complete: true,
      cursor: "",
    }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function executionContext() {
  const tasks: Promise<void>[] = [];
  return {
    context: {
      waitUntil: (task: Promise<void>) => { tasks.push(task); },
      passThroughOnException: () => {},
    },
    flush: async () => { await Promise.all(tasks); },
  };
}

async function requestChat(kv: KVNamespace) {
  const app = new Hono<{ Bindings: { KV: KVNamespace; TELEGRAM_BOT_TOKEN: string } }>();
  app.route("/api/telegram", telegram);
  const { context, flush } = executionContext();
  const response = await app.request(
    "/api/telegram/webhook",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "test-secret",
      },
      body: JSON.stringify({
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 123456, is_bot: false, first_name: "Test" },
          chat: { id: 789, type: "private" },
          text: "show my vault",
        },
      }),
    },
    { KV: kv, TELEGRAM_BOT_TOKEN: "test-token" } as any,
    context as any,
  );
  await flush();
  return response;
}

describe("Telegram webhook chat billing", () => {
  let kv: KVNamespace;

  beforeEach(async () => {
    vi.clearAllMocks();
    sentMessages.length = 0;
    kv = createMockKV();
    await kv.put(`tg-user:123456`, JSON.stringify({
      telegramUserId: 123456,
      operatorAddress: OPERATOR,
      vaults: [{ address: VAULT, chainId: 8453, name: "MyPool", operatorAddress: OPERATOR }],
      activeVaultIndex: 0,
      pairedAt: Date.now(),
      authVersion: 3,
    }));
    mocks.prepareTelegramPayment.mockResolvedValue({ paymentPayload: {}, paymentRequirements: {} });
    mocks.settleTelegramPayment.mockResolvedValue(undefined);
    mocks.processChat.mockResolvedValue({ reply: "Vault report", toolCalls: [] });
    mocks.telegramPaymentErrorMessage.mockReturnValue(null);
  });

  it("verifies payment before processChat and settles after the response", async () => {
    const response = await requestChat(kv);

    expect(response.status).toBe(200);
    expect(mocks.prepareTelegramPayment).toHaveBeenCalledWith(
      expect.objectContaining({ KV: kv }),
      OPERATOR,
      "POST",
      "/api/chat",
    );
    expect(mocks.processChat).toHaveBeenCalledOnce();
    expect(mocks.settleTelegramPayment).toHaveBeenCalledWith(
      expect.objectContaining({ KV: kv }),
      { paymentPayload: {}, paymentRequirements: {} },
      { "Settlement-Overrides": expect.stringContaining('"amount"') },
    );
    expect(sentMessages).toContain("Vault report");
  });

  it("blocks processChat and settlement when payment verification fails", async () => {
    mocks.prepareTelegramPayment.mockRejectedValue(new TelegramPaymentError("Payment verification failed"));
    mocks.telegramPaymentErrorMessage.mockReturnValue("Payment verification failed");

    const response = await requestChat(kv);

    expect(response.status).toBe(200);
    expect(mocks.processChat).not.toHaveBeenCalled();
    expect(mocks.settleTelegramPayment).not.toHaveBeenCalled();
    expect(sentMessages.some(text => text.includes("Payment verification failed"))).toBe(true);
  });
});
