import { describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import type { Env } from "../src/types.js";

const mocks = vi.hoisted(() => ({
  verifyOperatorOwnership: vi.fn(),
  executeToolCall: vi.fn(),
  executeTxList: vi.fn(),
}));

vi.mock("../src/services/auth.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/services/auth.js")>(),
  verifyOperatorOwnership: mocks.verifyOperatorOwnership,
}));
vi.mock("../src/llm/client.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/llm/client.js")>(),
  executeToolCall: mocks.executeToolCall,
}));
vi.mock("../src/services/execution.js", () => ({
  executeTxList: mocks.executeTxList,
  formatOutcomesMarkdown: vi.fn(),
}));

import { twapSkill, type TwapOrder } from "../src/skills/twap.js";

const VAULT = "0x3333333333333333333333333333333333333333" as Address;
const OPERATOR = "0x1111111111111111111111111111111111111111" as Address;

function dueOrder(): TwapOrder {
  return {
    id: 1,
    side: "sell",
    sellToken: "USDC",
    buyToken: "GRG",
    sellTokenAddress: "0x4444444444444444444444444444444444444444",
    buyTokenAddress: "0x5555555555555555555555555555555555555555",
    totalAmount: "10",
    amountSpent: "0",
    sliceAmount: "10",
    sliceCount: 1,
    slicesExecuted: 0,
    intervalMinutes: 5,
    dex: "0x",
    chainId: 8453,
    vaultAddress: VAULT,
    operatorAddress: OPERATOR,
    active: true,
    createdAt: Date.now() - 10 * 60_000,
    consecutiveFailures: 0,
    totalBought: "0",
  };
}

describe("TWAP scheduled authorization", () => {
  it("does not build or execute a slice after ownership is lost", async () => {
    const order = dueOrder();
    const store = new Map<string, string>([[`twap:${VAULT}`, JSON.stringify([order])]]);
    const env = {
      KV: {
        get: async (key: string) => store.get(key) ?? null,
        put: async (key: string, value: string) => { store.set(key, value); },
        list: async () => ({ keys: [{ name: `twap:${VAULT}` }], list_complete: true }),
      },
    } as unknown as Env;
    mocks.verifyOperatorOwnership.mockRejectedValue(new Error("Access denied"));

    await twapSkill.runDue(env);

    expect(mocks.verifyOperatorOwnership).toHaveBeenCalledWith({
      operatorAddress: OPERATOR,
      vaultAddress: VAULT,
      preferredChainId: 8453,
    });
    expect(mocks.executeToolCall).not.toHaveBeenCalled();
    expect(mocks.executeTxList).not.toHaveBeenCalled();
    const saved = JSON.parse(store.get(`twap:${VAULT}`)!) as TwapOrder[];
    expect(saved[0].consecutiveFailures).toBe(1);
    expect(saved[0].lastError).toBe("Access denied");
  });
});
