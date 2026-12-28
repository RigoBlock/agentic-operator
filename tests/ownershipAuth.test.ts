import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";

const mockIsVaultOwner = vi.hoisted(() => vi.fn());

vi.mock("../src/services/vault.js", () => ({
  isVaultOwner: mockIsVaultOwner,
}));

import { verifyOperatorOwnership } from "../src/services/auth.js";

const VAULT = "0x3333333333333333333333333333333333333333" as Address;

describe("chain-bound vault ownership", () => {
  beforeEach(() => {
    mockIsVaultOwner.mockReset();
  });

  it("does not authorize a mainnet request using ownership on another chain", async () => {
    const operator = "0x1111111111111111111111111111111111111111";
    mockIsVaultOwner.mockImplementation(async (chainId: number) => chainId === 11155111);

    await expect(verifyOperatorOwnership({
      operatorAddress: operator,
      vaultAddress: VAULT,
      preferredChainId: 1,
    })).rejects.toMatchObject({ status: 403 });

    expect(mockIsVaultOwner).toHaveBeenCalledOnce();
    expect(mockIsVaultOwner).toHaveBeenCalledWith(1, VAULT, operator);
  });

  it("checks current ownership independently on every requested chain", async () => {
    const operator = "0x2222222222222222222222222222222222222222";
    mockIsVaultOwner.mockResolvedValue(true);

    await verifyOperatorOwnership({ operatorAddress: operator, vaultAddress: VAULT, preferredChainId: 1 });
    await verifyOperatorOwnership({ operatorAddress: operator, vaultAddress: VAULT, preferredChainId: 1 });
    await verifyOperatorOwnership({ operatorAddress: operator, vaultAddress: VAULT, preferredChainId: 8453 });

    expect(mockIsVaultOwner).toHaveBeenCalledTimes(3);
    expect(mockIsVaultOwner).toHaveBeenNthCalledWith(1, 1, VAULT, operator);
    expect(mockIsVaultOwner).toHaveBeenNthCalledWith(2, 1, VAULT, operator);
    expect(mockIsVaultOwner).toHaveBeenNthCalledWith(3, 8453, VAULT, operator);
  });

  it("fails closed on the requested chain when its ownership read fails", async () => {
    const operator = "0x4444444444444444444444444444444444444444";
    mockIsVaultOwner.mockRejectedValue(new Error("RPC unavailable"));

    await expect(verifyOperatorOwnership({
      operatorAddress: operator,
      vaultAddress: VAULT,
      preferredChainId: 8453,
    })).rejects.toMatchObject({ status: 503 });
    expect(mockIsVaultOwner).toHaveBeenCalledOnce();
  });

  it("requires a chain whenever a vault is supplied", async () => {
    await expect(verifyOperatorOwnership({
      operatorAddress: "0x5555555555555555555555555555555555555555",
      vaultAddress: VAULT,
    })).rejects.toMatchObject({ status: 400 });
    expect(mockIsVaultOwner).not.toHaveBeenCalled();
  });
});
