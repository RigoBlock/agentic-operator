import { describe, expect, it } from "vitest";
import { estimateInferenceCost } from "../src/services/inferenceCost.js";

describe("inference cost", () => {
  it("charges actual token usage with the configured 10% markup", () => {
    expect(estimateInferenceCost({
      reply: "ok",
      modelsUsed: ["moonshotai/kimi-k3.1-pro-highspeed"],
      finalModel: "moonshotai/kimi-k3.1-pro-highspeed",
      usage: { inputTokens: 15_017, cachedInputTokens: 0, outputTokens: 129 },
    })).toBe("$0.0689");
  });

  it("charges cached input at the cached rate across every model step", () => {
    expect(estimateInferenceCost({
      reply: "done",
      modelsUsed: ["moonshotai/kimi-k3.1-pro-highspeed"],
      finalModel: "moonshotai/kimi-k3.1-pro-highspeed",
      usage: { inputTokens: 30_287, cachedInputTokens: 28_000, outputTokens: 405 },
    })).toBe("$0.0251");
  });

  it("uses GLM's lower rates and does not invent a cached-token discount", () => {
    expect(estimateInferenceCost({
      reply: "done",
      modelsUsed: ["@cf/zai-org/glm-4.7-flash"],
      finalModel: "@cf/zai-org/glm-4.7-flash",
      usage: { inputTokens: 100_000, cachedInputTokens: 80_000, outputTokens: 1_000 },
    })).toBe("$0.0071");
  });

  it("uses DeepSeek V4.1 Flash pricing, including its cached-input rate", () => {
    expect(estimateInferenceCost({
      reply: "done",
      modelsUsed: ["@cf/deepseek-ai/deepseek-v4.1-flash-1017"],
      finalModel: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
      usage: { inputTokens: 100_000, cachedInputTokens: 80_000, outputTokens: 1_000 },
    })).toBe("$0.0084");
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
