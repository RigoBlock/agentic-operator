import type { ChatResponse } from "../types.js";
import { getToolX402Price } from "../llm/tools.js";

const DEFAULT_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const CHAT_BASE_FEE_USD = 0.001;
const MODEL_PRICING: Record<string, { input: number; cachedInput?: number; output: number }> = {
  [DEFAULT_MODEL]: { input: 0.30, cachedInput: 0.006, output: 1.20 },
  "@cf/openai/gpt-oss-20b": { input: 0.20, output: 0.30 },
  "@cf/zai-org/glm-4.7-flash": { input: 0.0605, output: 0.40 },
  "moonshotai/kimi-k3.1-pro-highspeed": { input: 4.0, cachedInput: 0.2, output: 20.0 },
};

export function estimateInferenceCost(
  response: ChatResponse,
  serverInference = true,
): string {
  const toolName = response.toolCalls?.[0]?.name;
  if (!serverInference) return toolName ? getToolX402Price(toolName) : "$0.0010";
  if ((response.modelsUsed?.length ?? 0) === 0) {
    return toolName ? getToolX402Price(toolName) : "$0.0010";
  }
  if (!response.usage) {
    throw new Error("Model token usage is unavailable; cannot calculate the x402 inference cost.");
  }

  const pricing = MODEL_PRICING[response.finalModel || DEFAULT_MODEL] || MODEL_PRICING[DEFAULT_MODEL];
  const { inputTokens, cachedInputTokens, outputTokens } = response.usage;
  const uncachedInput = Math.max(0, inputTokens - cachedInputTokens);
  const cachedPrice = pricing.cachedInput ?? pricing.input;
  const cost = ((uncachedInput * pricing.input + cachedInputTokens * cachedPrice + outputTokens * pricing.output) / 1_000_000) * 1.10;
  return `$${Math.min(0.20, CHAT_BASE_FEE_USD + cost).toFixed(4)}`;
}
