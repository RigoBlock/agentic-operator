import { describe, expect, it, vi } from "vitest";

vi.mock("@x402/core/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@x402/core/server")>();
  actual.x402ResourceServer.prototype.initialize = vi.fn().mockResolvedValue(undefined);
  return {
    ...actual,
    HTTPFacilitatorClient: class {
      getSupported = vi.fn(async () => ({
        kinds: [{ x402Version: 2, scheme: "upto", network: "eip155:8453", extra: { facilitatorAddress: "0x2222222222222222222222222222222222222222" } }],
        extensions: [],
        signers: {},
      }));
    },
  };
});

vi.mock("@coinbase/x402", async (importOriginal) => ({
  ...await importOriginal<typeof import("@coinbase/x402")>(),
  createFacilitatorConfig: vi.fn(() => ({})),
}));

import { app } from "../src/index.js";
import { createValidTestEnv } from "./testEnv.js";

const env = createValidTestEnv({
  KV: {
    get: async () => null,
    put: async () => undefined,
    delete: async () => undefined,
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace,
});

describe("browser x402 CORS", () => {
  it("allows browser agents to send PAYMENT-SIGNATURE", async () => {
    const response = await app.request("/api/quote", {
      method: "OPTIONS",
      headers: {
        Origin: "https://agent.example",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "PAYMENT-SIGNATURE,Content-Type",
      },
    }, env);

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Allow-Headers")).toContain("PAYMENT-SIGNATURE");
  });

  it("exposes payment requirements and settlement headers to browser agents", async () => {
    const response = await app.request("/api/health", {
      headers: { Origin: "https://agent.example" },
    }, env);

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("PAYMENT-REQUIRED");
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("PAYMENT-RESPONSE");
  });
});
