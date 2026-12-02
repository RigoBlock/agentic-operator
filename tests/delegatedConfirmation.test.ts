import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const delegatedSource = readFileSync(join(__dirname, "../public/frontend/tx-delegated.js"), "utf8");
const chatStreamSource = readFileSync(join(__dirname, "../public/frontend/chat-stream.js"), "utf8");

describe("delegated confirmation wiring", () => {
  it("never sends client-held calldata to the direct execution endpoint", () => {
    expect(delegatedSource).not.toContain("/api/delegation/execute");
    expect(delegatedSource).not.toContain("transaction: {");
    expect(delegatedSource).toContain('fetchWithPayment("/api/chat"');
    expect(delegatedSource).toContain("operationId,");
  });

  it("passes the response operation ID to single and multi-transaction cards", () => {
    expect(chatStreamSource).toContain("showDelegatedConfirmation(txs[0], null, event.operationId)");
    expect(chatStreamSource).toContain("showMultiDelegatedConfirmation(txs, null, event.operationId)");
    expect(chatStreamSource).toContain("showDelegatedConfirmation(data.transaction, fallbackNote, data.operationId)");
    expect(chatStreamSource).toContain("showMultiDelegatedConfirmation(txList, fallbackNote, data.operationId)");
  });
});
