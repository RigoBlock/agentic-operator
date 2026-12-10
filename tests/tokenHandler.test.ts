import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestContext } from "../src/types.js";

const mocks = vi.hoisted(() => ({
  readContract: vi.fn(),
  getRpcProvider: vi.fn(),
  registerVerifiedTokenAddress: vi.fn(),
  verifyAndRegisterToken: vi.fn(),
}));

vi.mock("../src/services/rpcClient.js", () => ({
  getRpcProvider: mocks.getRpcProvider,
}));
vi.mock("../src/services/tokenResolver.js", () => ({
  registerVerifiedTokenAddress: mocks.registerVerifiedTokenAddress,
  verifyAndRegisterToken: mocks.verifyAndRegisterToken,
}));

import { handle_verify_token } from "../src/llm/handlers/token.js";

const ADDRESS = "0x09188484e1ab980daef53a9755241d759c5b7d60";
const context: RequestContext = {
  vaultAddress: "0x2222222222222222222222222222222222222222",
  chainId: 8453,
  isBrowserRequest: true,
  executionMode: "delegated",
};

describe("verify_token chain-scoped verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRpcProvider.mockReturnValue({ readContract: mocks.readContract });
    mocks.readContract.mockImplementation(({ functionName }) =>
      Promise.resolve(functionName === "name" ? "Rigo Token" : "GRG"));
  });

  it("verifies an explicit address on the current Base context, ignoring a stale chain argument", async () => {
    const result = await handle_verify_token({} as never, context, {
      symbol: "GRG",
      identifier: ADDRESS,
      chain: "ethereum",
    }, "verify_token");

    expect(mocks.getRpcProvider).toHaveBeenCalledWith(8453);
    expect(mocks.readContract).toHaveBeenCalledTimes(2);
    expect(mocks.registerVerifiedTokenAddress).toHaveBeenCalledWith(8453, "GRG", ADDRESS, "Rigo Token");
    expect(mocks.verifyAndRegisterToken).not.toHaveBeenCalled();
    expect(result.message).toContain(`Verified GRG = ${ADDRESS} on Base`);
  });

  it("rejects a mismatched on-chain symbol without registering it", async () => {
    mocks.readContract.mockImplementation(({ functionName }) =>
      Promise.resolve(functionName === "name" ? "Other Token" : "OTHER"));

    await expect(handle_verify_token({} as never, context, {
      symbol: "GRG",
      identifier: ADDRESS,
    }, "verify_token")).rejects.toThrow("reports symbol OTHER, not GRG");
    expect(mocks.registerVerifiedTokenAddress).not.toHaveBeenCalled();
  });

  it("uses CoinGecko only for exact-name verification on the same current chain", async () => {
    mocks.verifyAndRegisterToken.mockResolvedValue(ADDRESS);

    await handle_verify_token({} as never, context, {
      symbol: "GRG",
      identifier: "Rigo Token",
      chain: "ethereum",
    }, "verify_token");

    expect(mocks.verifyAndRegisterToken).toHaveBeenCalledWith(8453, "GRG", "Rigo Token");
    expect(mocks.getRpcProvider).not.toHaveBeenCalled();
  });
});
