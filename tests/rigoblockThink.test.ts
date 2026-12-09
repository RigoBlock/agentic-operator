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
const operatorAddress = "0x1111111111111111111111111111111111111111";

function browserAgent(): any {
  const agent: any = Object.create(RigoblockThink.prototype);
  Object.defineProperty(agent, "state", { value: { operatorAddress } });
  Object.defineProperty(agent, "messages", { value: [] });
  return agent;
}

function artifacts() {
  return { transactions: [], toolCalls: [], modelsUsed: new Set<string>() };
}

describe("RigoblockThink native turn configuration", () => {
  it("uses the durable browser operator without a pre-turn ownership request", async () => {
    const agent = browserAgent();
    const configuration = await agent.resolveConfiguration({ body: { context } });
    expect(configuration.context.operatorAddress).toBe(operatorAddress);
    expect(configuration.context.operatorVerified).toBe(true);
    expect(configuration.internalPayment).toBe(true);
  });

  it("returns deterministic decoded tool errors to Think", async () => {
    const agent = browserAgent();
    const revert = "0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000568656c6c6f000000000000000000000000000000000000000000000000000000";
    mocks.executeToolCall.mockRejectedValue(new Error(`execution reverted: ${revert}`));
    const result = await agent.executeRigoblockTool({ context }, artifacts(), "get_swap_quote", {});
    expect(result.error).toBe(true);
    expect(result.message).toBe("Error: Contract reverted: hello");
  });

  it("does not reserve server-paid inference when the user supplies a provider key", async () => {
    const agent = browserAgent();
    const configuration = await agent.resolveConfiguration({
      body: { context, aiApiKey: "user-provider-key" },
    });
    expect(configuration.internalPayment).toBe(false);
  });

  it("uses Think's server-stamped submission metadata for JSON turns", async () => {
    const agent = browserAgent();
    const submitted = {
      context: { ...context, operatorAddress, operatorVerified: true },
      internalPayment: false,
      externalPayment: true,
    };
    Object.defineProperty(agent, "activeTurnMetadata", {
      value: { rigoblock: submitted },
    });
    const configuration = await agent.resolveConfiguration({
      body: { context: { ...context, operatorAddress: "0x0000000000000000000000000000000000000000" } },
    });
    expect(configuration).toBe(submitted);
  });

  it("resolves the default Moonshot model through Cloudflare's native AI Gateway provider", () => {
    const agent = browserAgent();
    agent.env = { AI: {} };
    const model = agent.resolveModel("moonshotai/kimi-k3.1-pro-highspeed");
    expect(model).toBeDefined();
    expect(model.specificationVersion).toBe("v4");
  });

  it("enables Think-native session compaction", () => {
    const agent = browserAgent();
    const session = {
      onCompaction: vi.fn(() => session),
      compactAfter: vi.fn(() => session),
    };
    agent.configureSession(session);
    expect(session.onCompaction).toHaveBeenCalledOnce();
    expect(session.compactAfter).toHaveBeenCalledWith(80_000);
  });

  it("persists finish-event usage and artifacts in Think message metadata", async () => {
    const agent = browserAgent();
    Object.defineProperty(agent, "name", { value: "request:test" });
    Object.defineProperty(agent, "activeTurnMetadata", {
      value: { rigoblock: { context: { ...context, aiApiKey: "user-provider-key" }, aiApiKey: "user-provider-key" } },
    });
    const config = await agent.beforeTurn({
      requestId: "turn-1",
      continuation: false,
      messages: [{ role: "user", content: "hello" }],
      body: {},
    });
    const metadata = config.messageMetadata({
      part: {
        type: "finish",
        totalUsage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 },
      },
    }).rigoblock;
    expect(metadata.requestId).toBe("turn-1");
    expect(metadata.usage).toEqual({ inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 });
    expect(metadata.context.aiApiKey).toBeUndefined();
    expect(config.tools.get_swap_quote).toBeDefined();
  });

  it("keeps Think error handling synchronous and schedules budget cleanup", () => {
    const agent = browserAgent();
    const kv = {
      get: vi.fn(async () => operatorAddress),
      delete: vi.fn(async () => undefined),
    };
    agent.ctx = { storage: { kv }, waitUntil: vi.fn() };
    const failure = new Error("payment failed");
    const result = agent.onChatError(failure, { requestId: "turn-1" });
    expect(result).toBe(failure);
    expect(kv.get).toHaveBeenCalledWith("budget:turn-1");
    expect(agent.ctx.waitUntil).toHaveBeenCalledOnce();
  });
});
