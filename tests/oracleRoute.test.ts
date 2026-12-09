/**
 * Oracle Route tests — POST /api/oracle/refresh
 *
 * Tests input validation, auth gate, and direction handling.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const { mockBuildTx, mockGetNativeSymbol } = vi.hoisted(() => ({
  mockBuildTx: vi.fn(),
  mockGetNativeSymbol: vi.fn(),
}));

vi.mock("../src/services/oraclePool.js", () => ({
  buildOraclePoolSwapTx: mockBuildTx,
  getNativeTokenSymbol: mockGetNativeSymbol,
}));

import { oracle } from "../src/routes/oracle.js";

function createApp() {
  const app = new Hono<{ Bindings: Record<string, unknown>; Variables: Record<string, unknown> }>();
  app.use("/api/oracle/*", async (c, next) => {
    if (c.req.header("x-test-x402-paid") === "true") {
      c.set("x402Paid", true);
    }
    if (c.req.header("x-test-operator-auth-verified") === "true") {
      c.set("operatorAuthVerified", true);
    }
    await next();
  });
  app.route("/api/oracle", oracle);
  return app;
}

function mockEnv(): Record<string, string> {
  return { ALCHEMY_API_KEY: "test-alchemy-key" };
}

describe("POST /api/oracle/refresh", () => {
  beforeEach(() => {
    mockBuildTx.mockReset();
    mockGetNativeSymbol.mockReset();
    mockGetNativeSymbol.mockReturnValue("ETH");
  });

  it("returns 401 when neither x402-paid nor browser-verified", async () => {
    const app = createApp();
    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "GRG", chainId: 8453 }),
      },
      mockEnv(),
    );
    expect(res.status).toBe(402);
  });

  it("returns 402 for browser-verified callers without payment", async () => {
    const app = createApp();
    const res = await app.request("/api/oracle/refresh", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-operator-auth-verified": "true" },
      body: JSON.stringify({ token: "GRG", chainId: 8453 }),
    }, mockEnv());
    expect(res.status).toBe(402);
  });

  it("returns 400 when token is missing", async () => {
    const app = createApp();
    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-x402-paid": "true" },
        body: JSON.stringify({ chainId: 8453 }),
      },
      mockEnv(),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toContain("token");
  });

  it("returns 400 when chainId is missing", async () => {
    const app = createApp();
    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-x402-paid": "true" },
        body: JSON.stringify({ token: "GRG" }),
      },
      mockEnv(),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toContain("chainId");
  });

  it("ignores legacy direction when tokenIn/tokenOut are provided", async () => {
    const app = createApp();
    mockBuildTx.mockResolvedValueOnce({
      transaction: { to: "0xRouter", data: "0xabc", value: "0x0" },
      poolInfo: { tokenSymbol: "GRG" },
    });

    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-x402-paid": "true" },
        body: JSON.stringify({ token: "GRG", chainId: 8453, direction: "swap", tokenIn: "ETH", tokenOut: "GRG", amount: "0.001" }),
      },
      mockEnv(),
    );
    expect(res.status).toBe(200);
    expect(mockBuildTx).toHaveBeenCalledWith(
      "GRG",
      "0.001",
      8453,

      undefined,
      "buy",
    );
  });

  it("returns 400 for invalid tokenIn/tokenOut pair", async () => {
    const app = createApp();
    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-x402-paid": "true" },
        body: JSON.stringify({ token: "GRG", chainId: 8453, tokenIn: "GRG", tokenOut: "USDC" }),
      },
      mockEnv(),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toContain("native token");
  });

  it("returns 400 for non-positive amount", async () => {
    const app = createApp();
    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-x402-paid": "true" },
        body: JSON.stringify({ token: "GRG", chainId: 8453, tokenIn: "GRG", tokenOut: "ETH", amount: "-1" }),
      },
      mockEnv(),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toContain("positive decimal number");
  });

  it("returns 400 for scientific notation amount", async () => {
    const app = createApp();
    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-x402-paid": "true" },
        body: JSON.stringify({ token: "GRG", chainId: 8453, tokenIn: "GRG", tokenOut: "ETH", amount: "1e-7" }),
      },
      mockEnv(),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toContain("Scientific notation is not supported");
  });

  it("returns 400 for invalid vaultAddress", async () => {
    const app = createApp();
    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-x402-paid": "true" },
        body: JSON.stringify({ token: "GRG", chainId: 8453, tokenIn: "GRG", tokenOut: "ETH", amount: "1", vaultAddress: "0x123" }),
      },
      mockEnv(),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toContain("vaultAddress must be a valid non-zero EVM address");
  });

  it("forwards valid request to buildOraclePoolSwapTx", async () => {
    const app = createApp();
    mockBuildTx.mockResolvedValueOnce({
      transaction: { to: "0xRouter", data: "0xabc", value: "0x0" },
      poolInfo: { tokenSymbol: "GRG" },
    });

    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-x402-paid": "true" },
        body: JSON.stringify({ token: "GRG", chainId: 8453, tokenIn: "GRG", tokenOut: "ETH", amount: "1.5" }),
      },
      mockEnv(),
    );

    expect(res.status).toBe(200);
    expect(mockBuildTx).toHaveBeenCalledWith(
      "GRG",
      "1.5",
      8453,

      undefined,
      "sell",
    );
  });

  it("returns 400 when amount is omitted", async () => {
    const app = createApp();

    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-x402-paid": "true" },
        body: JSON.stringify({ token: "GRG", chainId: 8453, tokenIn: "ETH", tokenOut: "GRG" }),
      },
      mockEnv(),
    );

    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toContain("amount");
    expect(mockBuildTx).not.toHaveBeenCalled();
  });

  it("returns 400 when amount is omitted for sell direction", async () => {
    const app = createApp();

    const res = await app.request(
      "/api/oracle/refresh",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-x402-paid": "true" },
        body: JSON.stringify({ token: "GRG", chainId: 8453, tokenIn: "GRG", tokenOut: "ETH" }),
      },
      mockEnv(),
    );

    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toContain("amount");
    expect(mockBuildTx).not.toHaveBeenCalled();
  });
});
