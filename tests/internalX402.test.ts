import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  processHTTPRequest: vi.fn(),
  processSettlement: vi.fn(),
}));

vi.mock("@coinbase/x402", async () => {
  const actual = await vi.importActual("@coinbase/x402");
  return { ...actual, createFacilitatorConfig: vi.fn(() => ({})) };
});

vi.mock("@x402/core/server", async () => {
  const actual = await vi.importActual("@x402/core/server");
  return {
    ...actual,
    HTTPFacilitatorClient: class {
      getSupported = vi.fn();
    },
    x402ResourceServer: class {
      register = vi.fn().mockReturnThis();
      registerExtension = vi.fn().mockReturnThis();
    },
    x402HTTPResourceServer: class {
      initialize = vi.fn().mockResolvedValue(undefined);
      processHTTPRequest = mocks.processHTTPRequest;
      processSettlement = mocks.processSettlement;
    },
  };
});

import {
  settleInternalX402Payment,
  verifyInternalX402Payment,
} from "../src/middleware/x402.js";
import type { Env } from "../src/types.js";

const env = {
  KV: {},
  CDP_API_KEY_ID: "test",
  CDP_API_KEY_SECRET: "test",
} as Env;

describe("in-worker x402 verification and settlement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.processHTTPRequest.mockImplementation(async (context: any) => {
      if (context.paymentHeader === "invalid") {
        return { type: "payment-error", response: { body: { error: "invalid_payment" } } };
      }
      return {
        type: "payment-verified",
        paymentPayload: { x402Version: 2 },
        paymentRequirements: { scheme: "upto" },
        declaredExtensions: {},
      };
    });
    mocks.processSettlement.mockResolvedValue({ success: true, headers: {} });
  });

  it("uses the normal resource-server pipeline and forwards actual-cost settlement headers", async () => {
    const payment = await verifyInternalX402Payment(env, "POST", "/api/chat", "signed");

    expect(mocks.processHTTPRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: "POST",
      path: "/api/chat",
      paymentHeader: "signed",
    }));
    expect(payment.context.adapter.getHeader("PAYMENT-SIGNATURE")).toBe("signed");

    await settleInternalX402Payment(env, payment, {
      "Settlement-Overrides": '{"amount":"$0.0037"}',
    });
    expect(mocks.processSettlement).toHaveBeenCalledWith(
      payment.paymentPayload,
      payment.paymentRequirements,
      payment.declaredExtensions,
      {
        request: payment.context,
        responseHeaders: { "Settlement-Overrides": '{"amount":"$0.0037"}' },
      },
    );
  });

  it("preserves direct-tool query parameters during verification", async () => {
    const payment = await verifyInternalX402Payment(
      env,
      "POST",
      "/api/tools?toolName=deploy_smart_pool",
      "signed",
    );

    expect(payment.context.path).toBe("/api/tools");
    expect(payment.context.adapter.getQueryParam?.("toolName")).toBe("deploy_smart_pool");
  });

  it("rejects invalid payments before returning a verified payment", async () => {
    await expect(verifyInternalX402Payment(env, "POST", "/api/chat", "invalid"))
      .rejects.toThrow("invalid_payment");
    expect(mocks.processSettlement).not.toHaveBeenCalled();
  });

  it("fails loudly when settlement is unsuccessful", async () => {
    const payment = await verifyInternalX402Payment(env, "POST", "/api/chat", "signed");
    mocks.processSettlement.mockResolvedValue({ success: false, errorReason: "facilitator_unavailable" });

    await expect(settleInternalX402Payment(env, payment)).rejects.toThrow("facilitator_unavailable");
  });
});
