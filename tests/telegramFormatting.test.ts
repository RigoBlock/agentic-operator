import { describe, expect, it } from "vitest";
import { formatOutcomesMarkdown } from "../src/services/execution.js";
import { markdownToTelegramHtml } from "../src/services/telegram.js";

describe("Telegram transaction confirmation formatting", () => {
  it("shows concise details and a clickable explorer link", () => {
    const explorerUrl = "https://uniscan.xyz/tx/0x769c99d3411e67035ece7d9f7babdc777112e126ad826ceeccd961514534c8ce";
    const markdown = formatOutcomesMarkdown([{
      tx: {
        to: "0x1111111111111111111111111111111111111111",
        data: "0x",
        value: "0x0",
        chainId: 130,
        gas: "0x0",
        description: "[Uniswap] Sell 0.002 ETH for ~61.746451 GRG | Price: 1 ETH = 30873.225500 GRG",
      },
      result: {
        txHash: "0x769c99d3411e67035ece7d9f7babdc777112e126ad826ceeccd961514534c8ce",
        chainId: 130,
        confirmed: true,
        blockNumber: 66169395,
        gasCostEth: "0 (sponsored)",
        sponsored: true,
        explorerUrl,
      },
    }]);

    expect(markdown).toBe(
      "✅ Sell 0.002 ETH for ~61.746451 GRG | Price: 1 ETH = 30873.225500 GRG\n" +
      `[View transaction on Uniscan](${explorerUrl})`,
    );
    expect(markdown).not.toContain("confirmed in block");
    expect(markdown).not.toContain("Gas:");
    expect(markdownToTelegramHtml(markdown)).toBe(
      "✅ Sell 0.002 ETH for ~61.746451 GRG | Price: 1 ETH = 30873.225500 GRG\n" +
      `<a href="${explorerUrl}">View transaction on Uniscan</a>`,
    );
  });

  it("escapes text and link attributes while preserving HTTP links", () => {
    expect(markdownToTelegramHtml(
      "Value < 2 & rising\n[View \"transaction\"](https://example.com/tx?a=1&b=\"two\")",
    )).toBe(
      "Value &lt; 2 &amp; rising\n" +
      '<a href="https://example.com/tx?a=1&amp;b=&quot;two&quot;">View &quot;transaction&quot;</a>',
    );
  });
});
