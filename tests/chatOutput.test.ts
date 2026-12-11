// @vitest-environment jsdom
// @ts-nocheck

import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ChatMessage } from "../src/frontend/chat-output.jsx";

describe("chat output components", () => {
  it("renders Markdown and keeps the proposal beside its execution receipt", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const transaction = {
      to: "0x1111111111111111111111111111111111111111",
      chainId: 8453,
      swapMeta: {
        sellAmount: "60",
        sellToken: "GRG",
        buyAmount: "0.002188",
        buyToken: "ETH",
        price: "1 GRG ≈ 0.000036 ETH",
        dex: "Uniswap",
      },
    };
    const message = {
      id: "assistant-1",
      role: "assistant",
      parts: [{ type: "text", text: "Swap **ready** on Base:" }],
      metadata: { rigoblock: { requestId: "turn-1", transactions: [transaction] } },
    };
    const response = {
      operationId: "operation-1",
      executionResult: {
        confirmed: true,
        chainId: 8453,
        txHash: `0x${"a".repeat(64)}`,
        explorerUrl: `https://basescan.org/tx/0x${"a".repeat(64)}`,
      },
    };

    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      root.render(React.createElement(ChatMessage, {
        message,
        response,
        onExecute: vi.fn(),
        onCancel: vi.fn(),
        onManual: vi.fn(),
        onSuggestion: vi.fn(),
      }));
    });

    expect(container.querySelector("strong")?.textContent).toBe("ready");
    expect(container.textContent).toContain("60 GRG");
    expect(container.textContent).toContain("0.002188 ETH");
    expect(container.textContent).toContain("1 GRG ≈ 0.000036 ETH");
    expect(container.textContent).toContain("Confirmed");
    expect(container.querySelector("a.receipt-link")?.textContent).toContain("View transaction");
    expect(container.querySelector("button.btn-agent-exec")).toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });
});
