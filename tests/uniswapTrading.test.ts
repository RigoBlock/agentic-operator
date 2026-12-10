import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/config.js")>(),
  resolveTokenAddress: vi.fn(async (_chainId: number, token: string) => token),
}));
vi.mock("../src/services/routerVersion.js", () => ({
  resolveUniversalRouterVersion: vi.fn(async () => "2.0"),
}));
vi.mock("../src/services/vault.js", () => ({
  getTokenDecimals: vi.fn(async () => 18),
}));

import { getUniswapQuote } from "../src/services/uniswapTrading.js";
import type { Env, SwapIntent } from "../src/types.js";

const intent: SwapIntent = {
  tokenIn: "0x09188484e1ab980daef53a9755241d759c5b7d60",
  tokenOut: "0x0000000000000000000000000000000000000000",
  amountIn: "60",
};

describe("Uniswap Trading API errors", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("fails clearly when the deployment has no Uniswap API key", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(getUniswapQuote({} as Env, intent, 8453, "0x1111111111111111111111111111111111111111"))
      .rejects.toThrow("UNISWAP_API_KEY is not configured for this deployment.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports an upstream 401 as API-key authentication failure without inventing a liquidity cause", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ errorCode: "UNAUTHORIZED" }, { status: 401 })));
    const env = { UNISWAP_API_KEY: "invalid-preview-key" } as Env;
    const request = getUniswapQuote(env, intent, 8453, "0x1111111111111111111111111111111111111111");
    await expect(request).rejects.toThrow("Uniswap Trading API authentication failed (401): UNAUTHORIZED");
    await expect(request).rejects.not.toThrow("insufficient on-chain liquidity");
  });
});
