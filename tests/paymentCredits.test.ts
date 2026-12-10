// @vitest-environment jsdom
// @ts-nocheck

import { beforeEach, describe, expect, it, vi } from "vitest";

const refreshBillingCache = vi.hoisted(() => vi.fn());
const setCreditAvailable = vi.hoisted(() => vi.fn());

vi.mock("/frontend/state.js", () => ({
  activeProvider: null,
  connectedAddress: "0x1111111111111111111111111111111111111111",
  apiHeaders: () => ({}),
  setCreditAvailable,
}));
vi.mock("/frontend/x402.js", () => ({
  refreshBillingCache,
  noteBalance: vi.fn(),
  setTopUpHandler: vi.fn(),
}));

import { refreshCreditStatus } from "../public/frontend/payment-ui.js";

describe("top-level chat credit status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = '<span id="billing-balance"></span><button id="send"></button>';
  });

  it("disables sending and prompts for a top-up when credits are insufficient", async () => {
    refreshBillingCache.mockResolvedValue(0.01);

    await expect(refreshCreditStatus()).resolves.toBe(0.01);

    expect(setCreditAvailable).toHaveBeenCalledWith(false, "Top up credits to send");
    expect(document.getElementById("billing-balance").textContent).toBe("Credits: 0.01 USDC");
    expect(document.getElementById("billing-balance").classList.contains("warning")).toBe(true);
  });

  it("enables sending when the balance covers a chat request", async () => {
    refreshBillingCache.mockResolvedValue(1.25);

    await expect(refreshCreditStatus()).resolves.toBe(1.25);

    expect(setCreditAvailable).toHaveBeenCalledWith(true);
    expect(document.getElementById("billing-balance").textContent).toBe("Credits: 1.25 USDC");
  });

  it("fails closed when billing status is unavailable", async () => {
    refreshBillingCache.mockResolvedValue(null);

    await expect(refreshCreditStatus()).resolves.toBeNull();

    expect(setCreditAvailable).toHaveBeenCalledWith(false, "Billing unavailable — retry");
    expect(document.getElementById("billing-balance").textContent).toBe("Credits unavailable");
  });
});
