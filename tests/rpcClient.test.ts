import { afterEach, describe, expect, it, vi } from "vitest";
import { getRpcProvider } from "../src/services/rpcClient.js";
import { withEnv } from "../src/services/envContext.js";
import { ERC20_ABI } from "../src/abi/erc20.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ACCOUNT = "0x8C7F05ceAd6d37E329ac833071D73fc11279779a";

afterEach(() => vi.unstubAllGlobals());

describe("Alchemy RPC error reporting", () => {
  it("returns the provider's origin error and uses the current environment origin", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "Origin trader.staging.rigoblock.com is not on whitelist." } }),
      { status: 403, headers: { "content-type": "application/json" } },
    ));
    vi.stubGlobal("fetch", fetchMock);
    const env = { PUBLIC_ORIGIN: "https://trader.staging.rigoblock.com", ALCHEMY_API_KEY: "test-key" } as never;

    await expect(withEnv(env, () => getRpcProvider(8453).readContract({
      address: USDC,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [ACCOUNT],
      blockTag: "latest",
    }))).rejects.toThrow("Alchemy RPC HTTP 403: Origin trader.staging.rigoblock.com is not on whitelist.");

    const init = fetchMock.mock.calls[0][1];
    expect(init?.headers).toMatchObject({ Origin: "https://trader.staging.rigoblock.com" });
  });
});
