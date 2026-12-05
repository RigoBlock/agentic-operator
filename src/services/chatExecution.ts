import type { ChatResponse, Env, RequestContext } from "../types.js";
import { formatOutcomesMarkdown } from "./execution.js";
import { runTransactionFlow, type ExecutionHooks } from "./transactionFlow.js";

export async function finalizeChatResponse(
  env: Env,
  response: ChatResponse,
  context: RequestContext,
  confirmExecution?: boolean,
  hooks: Partial<ExecutionHooks> = {},
): Promise<ChatResponse> {
  const transactions = response.transactions?.length
    ? response.transactions
    : response.transaction ? [response.transaction] : [];
  if (context.executionMode !== "delegated" || transactions.length === 0) return response;

  const result = await runTransactionFlow(
    env,
    context.operatorAddress || "",
    context.vaultAddress,
    transactions,
    response.reply,
    { requestConfirmation: async () => {}, ...hooks },
    confirmExecution ? (transactions.length === 1 ? "autonomous" : "confirm") : undefined,
    env.requestCache,
  );
  if (result.kind === "pending_confirmation") {
    response.operationId = result.operationId;
    response.reply = result.reply;
    return response;
  }

  const outcomes = result.outcomes || [];
  const results = outcomes.flatMap((outcome) => outcome.result ? [outcome.result] : []);
  const hasFallback = outcomes.some((outcome) => outcome.fallbackToManual);
  if (results.length === 1) {
    response.executionResult = results[0];
    if (!hasFallback && !results[0].reverted) {
      response.transaction = undefined;
      response.transactions = undefined;
    }
  } else if (results.length > 1) {
    response.executionResults = results;
    if (!hasFallback && results.every((result) => result.confirmed && !result.reverted)) {
      response.transaction = undefined;
      response.transactions = undefined;
    }
  }
  response.reply = formatOutcomesMarkdown(outcomes);
  return response;
}
