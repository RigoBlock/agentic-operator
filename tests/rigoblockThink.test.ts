import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ executeToolCall: vi.fn() }));
vi.mock("../src/llm/client.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/llm/client.js")>(),
  executeToolCall: mocks.executeToolCall,
}));

import { RigoblockThink } from "../src/agent/RigoblockThink.js";

const context = {
  vaultAddress: "0x2222222222222222222222222222222222222222" as const,
  chainId: 1,
  isBrowserRequest: true,
  executionMode: "manual" as const,
};

describe("RigoblockThink browser configuration", () => {
  it("does not perform an on-chain ownership check before a normal turn", async () => {
    const agent = Object.create(RigoblockThink.prototype);
    agent.browserOperator = "0x1111111111111111111111111111111111111111";
    expect(() => agent.configureWebTurn({ context })).not.toThrow();
    expect(agent.configuration.internalPayment).toBe(true);
  });

  it("returns deterministic decoded tool errors to Think", async () => {
    const agent: any = Object.create(RigoblockThink.prototype);
    agent.configuration = { context, aiApiKey: undefined };
    agent.toolResults = [];
    const revert = "0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000568656c6c6f000000000000000000000000000000000000000000000000000000";
    mocks.executeToolCall.mockRejectedValue(new Error(`execution reverted: ${revert}`));
    const result = await agent.executeRigoblockTool("get_swap_quote", {});
    expect(result.error).toBe(true);
    expect(result.message).toBe("Error: Contract reverted: hello");
  });

  it("does not reserve inference payment when the user supplies a provider key", async () => {
    const agent = Object.create(RigoblockThink.prototype);
    agent.browserOperator = "0x1111111111111111111111111111111111111111";
    await agent.configureWebTurn({ context, aiApiKey: "user-provider-key" });
    expect(agent.configuration.internalPayment).toBe(false);
  });

  it("enables Think-native session compaction", () => {
    const agent: any = Object.create(RigoblockThink.prototype);
    const session = {
      onCompaction: vi.fn(() => session),
      compactAfter: vi.fn(() => session),
    };

    agent.configureSession(session);

    expect(session.onCompaction).toHaveBeenCalledOnce();
    expect(session.compactAfter).toHaveBeenCalledWith(80_000);
  });

  it("keeps Think error handling synchronous and schedules budget cleanup", () => {
    const agent: any = Object.create(RigoblockThink.prototype);
    agent.configuration = { context: { ...context, operatorAddress: context.vaultAddress } };
    agent.internalPayment = {};
    agent.budgetReserved = true;
    agent.ctx = { waitUntil: vi.fn() };

    const failure = new Error("payment failed");
    const result = agent.onChatError(failure);

    expect(result).toBe(failure);
    expect(agent.internalPayment).toBeUndefined();
    expect(agent.budgetReserved).toBe(false);
    expect(agent.ctx.waitUntil).toHaveBeenCalledOnce();
  });
});
