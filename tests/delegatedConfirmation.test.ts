import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const delegatedSource = readFileSync(join(__dirname, "../public/frontend/tx-delegated.js"), "utf8");
const chatTransactionSource = readFileSync(join(__dirname, "../public/frontend/chat-transactions.js"), "utf8");

describe("delegated confirmation wiring", () => {
  it("uses the dedicated execution endpoint without client-held calldata", () => {
    expect(delegatedSource).not.toContain("transaction: {");
    expect(delegatedSource).toContain('fetchWithPayment("/api/delegation/execute"');
    expect(delegatedSource).toContain("operationId,");
  });

  it("cancels the stored operation on the server instead of only hiding the card", () => {
    expect(delegatedSource).toContain('method: \'DELETE\'');
    expect(delegatedSource).toContain('/api/delegation/operation/${encodeURIComponent(operationId)}');
    expect(delegatedSource).toContain('Cancellation failed:');
  });

  it("passes the response operation ID to single and multi-transaction cards", () => {
    expect(chatTransactionSource).toContain("showDelegatedConfirmation(data.transaction, null, data.operationId)");
    expect(chatTransactionSource).toContain("showMultiDelegatedConfirmation(transactions, null, data.operationId)");
  });
});
