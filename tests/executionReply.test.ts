import { describe, expect, it } from "vitest";
import { guardUnbackedExecutionReply, hasExecutionClaim } from "../src/llm/client.js";

describe("unbacked execution claims", () => {
  it.each([
    "I executed the swap.",
    "I've successfully submitted the transaction.",
    "The transaction was confirmed on-chain.",
    "Swap executed successfully.",
    "Execution complete — the trade is done.",
  ])("replaces a direct model claim with an honest not-executed reply: %s", (reply) => {
    const guarded = guardUnbackedExecutionReply(reply);
    expect(guarded).toContain("nothing was executed");
    expect(guarded).toContain("prepare it for confirmation");
  });

  it.each([
    "The transaction is ready for your confirmation.",
    "Please execute the displayed transaction to continue.",
    "I couldn't execute the swap because the quote expired.",
    "Your vault holds 10 USDC.",
  ])("preserves replies that do not claim execution: %s", (reply) => {
    expect(hasExecutionClaim(reply)).toBe(false);
    expect(guardUnbackedExecutionReply(reply)).toBe(reply);
  });
});
