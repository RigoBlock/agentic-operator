import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AppVariables, Env } from "../src/types.js";
import { createShieldSettingsNamespace } from "./shieldSettingsMock.js";

const mocks = vi.hoisted(() => ({
  setWebhook: vi.fn(),
  createPairingCode: vi.fn(),
  verifyOperatorRequestAuth: vi.fn(),
  verifyOperatorOwnership: vi.fn(async () => undefined),
  getTelegramUser: vi.fn(),
  answerCallbackQuery: vi.fn(),
  clearReplyMarkup: vi.fn(),
  sendMessage: vi.fn(),
  executeStoredSimulation: vi.fn(),
  formatOutcomesMarkdown: vi.fn(),
  cancelPendingOperation: vi.fn(),
  signBillingPayment: vi.fn(),
  verifyInternalX402Payment: vi.fn(),
  settleInternalX402Payment: vi.fn(),
}));

vi.mock("../src/services/auth.js", () => ({
  verifyOperatorRequestAuth: mocks.verifyOperatorRequestAuth,
  verifyOperatorOwnership: mocks.verifyOperatorOwnership,
  AuthError: class AuthError extends Error {},
}));

vi.mock("../src/services/telegram.js", () => ({
  setWebhook: mocks.setWebhook,
  getWebhookSecret: vi.fn(() => "secret"),
  sendMessage: mocks.sendMessage,
  answerCallbackQuery: mocks.answerCallbackQuery,
  clearReplyMarkup: mocks.clearReplyMarkup,
  escapeHtml: (value: string) => value,
  markdownToTelegramHtml: (value: string) => value,
}));

vi.mock("../src/services/execution.js", () => ({
  executeStoredSimulation: mocks.executeStoredSimulation,
  formatOutcomesMarkdown: mocks.formatOutcomesMarkdown,
}));

vi.mock("../src/services/pendingOperation.js", () => ({
  cancelPendingOperation: mocks.cancelPendingOperation,
}));

vi.mock("../src/services/billing.js", () => ({
  signBillingPayment: mocks.signBillingPayment,
}));

vi.mock("../src/middleware/x402.js", () => ({
  verifyInternalX402Payment: mocks.verifyInternalX402Payment,
  settleInternalX402Payment: mocks.settleInternalX402Payment,
}));

vi.mock("../src/services/telegramPairing.js", () => ({
  createPairingCode: mocks.createPairingCode,
  getTelegramUser: mocks.getTelegramUser,
  verifyPairingCode: vi.fn(),
}));

import { handleTelegramAction, handleTelegramPairing, telegram } from "../src/routes/telegram.js";

const body = {
  operatorAddress: "0xCA35b7d915458EF540aDe6068dFe2F44E8fa733c",
  vaultAddress: "0xA0F9C380ad1E1be09046319fd907335B2B452B37",
  vaultName: "Vault",
  chainId: 8453,
  authSignature: "0xdeadbeef",
  authTimestamp: Date.now(),
};

function request() {
  const app = new Hono();
  app.route("/api/telegram", telegram);
  return app.request("/api/telegram/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, {
    KV: { put: vi.fn() },
    TELEGRAM_BOT_TOKEN: "token",
    TELEGRAM_WEBHOOK_URL: "https://direct.workers.dev/messengers/telegram/webhook",
  } as any);
}

describe("Telegram pairing webhook registration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyOperatorRequestAuth.mockResolvedValue(undefined);
    mocks.setWebhook.mockResolvedValue(undefined);
    mocks.createPairingCode.mockResolvedValue("ABC123");
    mocks.sendMessage.mockResolvedValue({});
    mocks.getTelegramUser.mockResolvedValue({
      telegramUserId: 123,
      operatorAddress: body.operatorAddress,
      vaults: [{ address: body.vaultAddress, chainId: 8453, name: "Vault", operatorAddress: body.operatorAddress }],
      activeVaultIndex: 0,
      authVersion: 3,
    });
    mocks.executeStoredSimulation.mockResolvedValue([]);
    mocks.formatOutcomesMarkdown.mockReturnValue("✅ Confirmed");
  });

  it("registers the webhook before issuing a pairing code", async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(mocks.setWebhook).toHaveBeenCalledWith(
      "token",
      "https://direct.workers.dev/messengers/telegram/webhook",
      "secret",
    );
    expect(mocks.setWebhook).toHaveBeenCalledBefore(mocks.createPairingCode);
  });

  it("does not issue a pairing code when webhook registration fails", async () => {
    mocks.setWebhook.mockRejectedValue(new Error("Telegram API setWebhook: failed"));
    const response = await request();
    expect(response.status).toBe(500);
    expect(mocks.createPairingCode).not.toHaveBeenCalled();
  });
});

describe("Telegram transaction actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendMessage.mockResolvedValue({});
    mocks.getTelegramUser.mockResolvedValue({
      telegramUserId: 123,
      operatorAddress: body.operatorAddress,
      vaults: [{ address: body.vaultAddress, chainId: 8453, name: "Vault", operatorAddress: body.operatorAddress }],
      activeVaultIndex: 0,
      authVersion: 3,
    });
    mocks.executeStoredSimulation.mockResolvedValue([]);
    mocks.formatOutcomesMarkdown.mockReturnValue("✅ Confirmed");
    mocks.signBillingPayment.mockResolvedValue({ paymentSignature: "signed" });
    mocks.verifyInternalX402Payment.mockResolvedValue({});
  });

  function actionRequest(data: string) {
    const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
    app.post("/messengers/telegram/webhook", async (c) => (await handleTelegramAction(c)) ?? c.notFound());
    return app.request("/messengers/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret" },
      body: JSON.stringify({
        callback_query: {
          id: "query-1",
          data,
          from: { id: 123 },
          message: { chat: { id: 1 }, message_id: 10 },
        },
      }),
    }, {
      KV: {},
      TELEGRAM_BOT_TOKEN: "token",
    } as any);
  }

  it("executes the exact stored operation and clears the buttons", async () => {
    const response = await actionRequest("exec:operation-1");
    expect(response.status).toBe(200);
    expect(mocks.answerCallbackQuery).toHaveBeenCalledWith("token", "query-1");
    expect(mocks.executeStoredSimulation).toHaveBeenCalledWith(
      expect.objectContaining({ requestCache: expect.any(Map) }),
      "operation-1",
      body.vaultAddress,
      body.operatorAddress,
      expect.any(Map),
    );
    expect(mocks.clearReplyMarkup).toHaveBeenCalledWith("token", 1, 10);
    expect(mocks.settleInternalX402Payment).toHaveBeenCalledWith(
      expect.anything(),
      {},
      { "Settlement-Overrides": JSON.stringify({ amount: "$0.002706" }) },
    );
    expect(mocks.sendMessage).toHaveBeenCalledWith("token", 1, "⏳ Broadcasting transaction…");
    expect(mocks.sendMessage).toHaveBeenCalledWith("token", 1, "✅ Confirmed");
  });

  it("does not execute after the paired operator loses vault ownership", async () => {
    mocks.verifyOperatorOwnership.mockRejectedValueOnce(new Error("Access denied"));
    const response = await actionRequest("exec:operation-1");
    expect(response.status).toBe(200);
    expect(mocks.executeStoredSimulation).not.toHaveBeenCalled();
    expect(mocks.signBillingPayment).not.toHaveBeenCalled();
    expect(mocks.sendMessage).toHaveBeenCalledWith("token", 1, "Access denied");
  });

  it("cancels the stored operation without broadcasting", async () => {
    const response = await actionRequest("cancel:operation-1");
    expect(response.status).toBe(200);
    expect(mocks.cancelPendingOperation).toHaveBeenCalledWith(
      expect.objectContaining({ KV: expect.anything() }),
      "operation-1",
    );
    expect(mocks.executeStoredSimulation).not.toHaveBeenCalled();
    expect(mocks.sendMessage).toHaveBeenCalledWith("token", 1, "❌ Transaction cancelled.");
  });
});


describe("Telegram operator commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendMessage.mockResolvedValue({});
    mocks.getTelegramUser.mockResolvedValue({
      telegramUserId: 123,
      operatorAddress: body.operatorAddress,
      vaults: [{ address: body.vaultAddress, chainId: 137, name: "Vault", operatorAddress: body.operatorAddress }],
      activeVaultIndex: 0,
      authVersion: 3,
    });
  });

  it("sets the Swap Shield override and confirms it without inference", async () => {
    const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
    app.post("/messengers/telegram/webhook", async (c) => (await handleTelegramPairing(c)) ?? c.notFound());
    const kv = { put: vi.fn(async () => undefined) };
    const response = await app.request("/messengers/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret" },
      body: JSON.stringify({
        message: { text: "/swapshield 10%", chat: { id: 1 }, from: { id: 123 } },
      }),
    }, {
      KV: kv,
      SHIELD_SETTINGS: createShieldSettingsNamespace(kv as any, body.operatorAddress),
      TELEGRAM_BOT_TOKEN: "token",
    } as any);

    expect(response.status).toBe(200);
    expect(kv.put).toHaveBeenCalledWith(
      `swap-shield-tolerance:${body.operatorAddress.toLowerCase()}`,
      "10",
      { expirationTtl: 600 },
    );
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      "token",
      1,
      expect.stringContaining("Swap Shield tolerance temporarily set to 10% for 10 minutes"),
    );
  });

  it("sets the NAV Shield threshold and confirms it without inference", async () => {
    const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
    app.post("/messengers/telegram/webhook", async (c) => (await handleTelegramPairing(c)) ?? c.notFound());
    const kv = { put: vi.fn(async () => undefined) };
    const response = await app.request("/messengers/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret" },
      body: JSON.stringify({
        message: { text: "/navshield 20%", chat: { id: 1 }, from: { id: 123 } },
      }),
    }, {
      KV: kv,
      SHIELD_SETTINGS: createShieldSettingsNamespace(kv as any, body.operatorAddress),
      TELEGRAM_BOT_TOKEN: "token",
    } as any);

    expect(response.status).toBe(200);
    expect(kv.put).toHaveBeenCalledWith(
      `nav-shield-pct:${body.operatorAddress.toLowerCase()}`,
      "20",
      { expirationTtl: 600 },
    );
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      "token",
      1,
      expect.stringContaining("NAV Shield temporarily set to 20% for 10 minutes"),
    );
  });
});
