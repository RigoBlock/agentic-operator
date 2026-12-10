import { describe, expect, it, vi } from "vitest";

vi.mock("../src/services/transactionFlow.js", () => ({
  runTransactionFlow: vi.fn(async () => ({
    kind: "executed",
    outcomes: [{
      tx: { description: "Swap" },
      result: { confirmed: true, reverted: true },
      error: "Delegation not configured",
    }],
  })),
}));

import { finalizeChatResponse } from "../src/services/chatExecution.js";
import type { Env, RequestContext } from "../src/types.js";

describe("finalizeChatResponse", () => {
  it("preserves the agent reply and attaches deterministic execution evidence", async () => {
    const response = await finalizeChatResponse(
      {} as Env,
      { reply: "Swap prepared on Base via Uniswap", transaction: { description: "Swap" } as any },
      {
        vaultAddress: "0x1111111111111111111111111111111111111111",
        chainId: 8453,
        operatorAddress: "0x2222222222222222222222222222222222222222",
        isBrowserRequest: true,
        executionMode: "delegated",
      } as RequestContext,
      true,
    );
    expect(response.reply).toBe("Swap prepared on Base via Uniswap");
    expect(response.executionResult?.reverted).toBe(true);
  });
});
