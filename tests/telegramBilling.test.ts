import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signBillingPayment: vi.fn(),
  verifyInternalX402Payment: vi.fn(),
  settleInternalX402Payment: vi.fn(),
}));

vi.mock("../src/services/billing.js", () => ({
  BillingError: class BillingError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
  signBillingPayment: mocks.signBillingPayment,
}));

vi.mock("../src/middleware/x402.js", () => ({
  verifyInternalX402Payment: mocks.verifyInternalX402Payment,
  settleInternalX402Payment: mocks.settleInternalX402Payment,
}));

import { BillingError } from "../src/services/billing.js";
import {
  prepareTelegramPayment,
  runTelegramPaid,
  settleTelegramPayment,
  telegramPaymentErrorMessage,
  TelegramPaymentError,
} from "../src/services/telegramBilling.js";
import type { Env } from "../src/types.js";

const env = { KV: {} } as Env;
const operator = "0x1111111111111111111111111111111111111111";
const verifiedPayment = { paymentPayload: {}, paymentRequirements: {}, context: {} };

describe("Telegram x402 billing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.signBillingPayment.mockResolvedValue({ paymentSignature: "signed-payment" });
    mocks.verifyInternalX402Payment.mockResolvedValue(verifiedPayment);
    mocks.settleInternalX402Payment.mockResolvedValue(undefined);
  });

  it("signs from the operator deposit, verifies before work, and settles actual-cost headers", async () => {
    const events: string[] = [];
    mocks.verifyInternalX402Payment.mockImplementation(async () => {
      events.push("verify");
      return verifiedPayment;
    });
    mocks.settleInternalX402Payment.mockImplementation(async () => {
      events.push("settle");
    });

    const result = await runTelegramPaid(
      env,
      operator,
      "POST",
      "/api/chat",
      async () => {
        events.push("work");
        return { reply: "done" };
      },
      () => ({ "Settlement-Overrides": '{"amount":"$0.0042"}' }),
    );

    expect(result).toEqual({ reply: "done" });
    expect(events).toEqual(["verify", "work", "settle"]);
    expect(mocks.signBillingPayment).toHaveBeenCalledWith(env, operator, "POST", "/api/chat");
    expect(mocks.verifyInternalX402Payment).toHaveBeenCalledWith(env, "POST", "/api/chat", "signed-payment");
    expect(mocks.settleInternalX402Payment).toHaveBeenCalledWith(
      env,
      verifiedPayment,
      { "Settlement-Overrides": '{"amount":"$0.0042"}' },
    );
  });

  it("does no work when the prefunded wallet cannot cover the request", async () => {
    mocks.signBillingPayment.mockRejectedValue(new BillingError("insufficient_deposit", "Balance too low"));
    const operation = vi.fn();

    await expect(runTelegramPaid(env, operator, "POST", "/api/chat", operation))
      .rejects.toThrow("Balance too low");
    expect(operation).not.toHaveBeenCalled();
    expect(mocks.verifyInternalX402Payment).not.toHaveBeenCalled();
    expect(mocks.settleInternalX402Payment).not.toHaveBeenCalled();
  });

  it("does no work when payment verification fails", async () => {
    mocks.verifyInternalX402Payment.mockRejectedValue(new Error("invalid payment"));
    const operation = vi.fn();

    await expect(runTelegramPaid(env, operator, "POST", "/api/tools", operation))
      .rejects.toBeInstanceOf(TelegramPaymentError);
    expect(operation).not.toHaveBeenCalled();
    expect(mocks.settleInternalX402Payment).not.toHaveBeenCalled();
  });

  it("does not settle a request whose operation failed", async () => {
    await expect(runTelegramPaid(
      env,
      operator,
      "POST",
      "/api/chat",
      async () => { throw new Error("tool failed"); },
    )).rejects.toThrow("tool failed");
    expect(mocks.settleInternalX402Payment).not.toHaveBeenCalled();
  });

  it("surfaces settlement failure instead of silently treating it as paid", async () => {
    mocks.settleInternalX402Payment.mockRejectedValue(new Error("facilitator unavailable"));
    const payment = await prepareTelegramPayment(env, operator, "POST", "/api/chat");

    await expect(settleTelegramPayment(env, payment)).rejects.toThrow(/could not be settled/);
  });

  it("gives an actionable top-up message for an insufficient deposit", () => {
    const message = telegramPaymentErrorMessage(new BillingError("insufficient_deposit", "Balance too low"));
    expect(message).toContain("top up USDC on Base");
  });
});
