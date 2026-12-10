import { describe, expect, it } from "vitest";
import { estimateInferenceCost } from "../src/services/inferenceCost.js";

describe("inference cost", () => {
  it("charges actual token usage with the configured 10% markup", () => {
    expect(estimateInferenceCost({
      reply: "ok",
      modelsUsed: ["moonshotai/kimi-k3.1-pro-highspeed"],
      finalModel: "moonshotai/kimi-k3.1-pro-highspeed",
      usage: { inputTokens: 15_017, cachedInputTokens: 0, outputTokens: 129 },
    })).toBe("$0.0699");
  });

  it("charges cached input at the cached rate across every model step", () => {
    expect(estimateInferenceCost({
      reply: "done",
      modelsUsed: ["moonshotai/kimi-k3.1-pro-highspeed"],
      finalModel: "moonshotai/kimi-k3.1-pro-highspeed",
      usage: { inputTokens: 30_287, cachedInputTokens: 28_000, outputTokens: 405 },
    })).toBe("$0.0261");
  });

  it("uses GLM's lower rates and does not invent a cached-token discount", () => {
    expect(estimateInferenceCost({
      reply: "done",
      modelsUsed: ["@cf/zai-org/glm-4.7-flash"],
      finalModel: "@cf/zai-org/glm-4.7-flash",
      usage: { inputTokens: 100_000, cachedInputTokens: 80_000, outputTokens: 1_000 },
    })).toBe("$0.0081");
  });

  it("uses DeepSeek V4.1 Flash pricing, including its cached-input rate", () => {
    expect(estimateInferenceCost({
      reply: "done",
      modelsUsed: ["@cf/deepseek-ai/deepseek-v4.1-flash-1017"],
      finalModel: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
      usage: { inputTokens: 100_000, cachedInputTokens: 80_000, outputTokens: 1_000 },
    })).toBe("$0.0094");
  });

  it("adds the base fee to low-cost inference instead of imposing a higher floor", () => {
    expect(estimateInferenceCost({
      reply: "done",
      modelsUsed: ["@cf/deepseek-ai/deepseek-v4.1-flash-1017"],
      finalModel: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
      usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 0 },
    })).toBe("$0.0013");
  });

  it("does not invent a character-based price when usage is missing", () => {
    expect(() => estimateInferenceCost({
      reply: "x".repeat(10_000),
      modelsUsed: ["moonshotai/kimi-k3.1-pro-highspeed"],
    })).toThrow("Model token usage is unavailable");
  });

  it("uses the direct tool price for caller-funded inference without requiring usage", () => {
    expect(estimateInferenceCost({
      reply: "quote",
      toolCalls: [{ name: "get_swap_quote", arguments: {} }],
      modelsUsed: ["caller/model"],
    }, false)).toBe("$0.0020");
  });
});
