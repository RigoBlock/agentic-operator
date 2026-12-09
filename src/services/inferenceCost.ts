import type { ChatMessage, ChatResponse } from "../types.js";
import { getToolX402Price } from "../llm/tools.js";

export function estimateInferenceCost(
  inputMessages: ChatMessage[],
  response: ChatResponse,
  serverInference = true,
): string {
  const toolName = response.toolCalls?.[0]?.name;
  if (!serverInference) return toolName ? getToolX402Price(toolName) : "$0.0030";
  if ((response.modelsUsed?.length ?? 0) === 0 && toolName) {
    return getToolX402Price(toolName);
  }

  let cost: number;
  if (response.usage) {
    const { inputTokens, cachedInputTokens, outputTokens } = response.usage;
    const uncachedInput = Math.max(0, inputTokens - cachedInputTokens);
    cost = ((uncachedInput * 4.0 + cachedInputTokens * 0.2 + outputTokens * 20.0) / 1_000_000) * 1.25;
  } else {
    const inputChars = inputMessages.reduce(
      (sum, message) => sum + (typeof message.content === "string" ? message.content.length : 0),
      0,
    );
    const outputChars =
      (response.reply?.length || 0) +
      (response.toolCalls?.reduce((sum, toolCall) => sum + JSON.stringify(toolCall).length, 0) || 0);
    cost = (inputChars / 4000) * 0.004 + (outputChars / 4000) * 0.02;
  }
  return `$${Math.max(0.003, Math.min(0.20, cost)).toFixed(4)}`;
}
