// @vitest-environment jsdom
// @ts-nocheck

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";

const appendMessage = vi.hoisted(() => vi.fn());
const handleChatResponse = vi.hoisted(() => vi.fn());
const useAgent = vi.hoisted(() => vi.fn());
const useAgentChat = vi.hoisted(() => vi.fn());

vi.mock("agents/react", () => ({ useAgent }));
vi.mock("@cloudflare/think/react", () => ({ useAgentChat }));
vi.mock("../src/frontend/conversations-ui.jsx", () => ({ ConversationSidebar: () => null }));
vi.mock("/frontend/conversations.js", () => ({ createConversation: vi.fn() }));
vi.mock("/frontend/state.js", () => ({
  chatEl: document.getElementById("chat"),
  commandHistory: [],
  connectedAddress: "0x1111111111111111111111111111111111111111",
  currentChainId: 1,
  enterStoppingMode: vi.fn(),
  exitStoppingMode: vi.fn(),
  executionMode: "manual",
  autoExecuteMode: "confirm",
  inputEl: document.getElementById("input"),
  setHistoryDraft: vi.fn(),
  setHistoryIndex: vi.fn(),
  vaultInput: { value: "" },
  getSessionToken: () => "session",
  getDeviceId: () => "0x11111111111111111111111111111111",
}));
vi.mock("/frontend/chat-ui.js", () => ({ appendMessage }));
vi.mock("/frontend/settings.js", () => ({
  getAiRequestParams: () => ({}),
  getSlippageBps: () => 100,
  slippageOverrideKey: () => "slippage",
}));
vi.mock("/frontend/wallet.js", () => ({ openWalletPicker: vi.fn() }));
vi.mock("/frontend/session.js", () => ({ ensureOperatorSession: vi.fn(async () => {}) }));
vi.mock("/frontend/payment-ui.js", () => ({ ensureChatCredits: vi.fn(async () => true) }));
vi.mock("/frontend/chat-transactions.js", () => ({ handleChatResponse }));

describe("Think empty conversation state", () => {
  it("keeps the composer available for prompt-first creation without repeated warnings", async () => {
    document.documentElement.innerHTML = readFileSync(join(__dirname, "../public/index.html"), "utf8");
    window.updateOnboardingVisibility = vi.fn();
    const call = vi.fn(async () => ({ reply: "ok" }));
    useAgent.mockReturnValue({ connectionError: null, call, close: vi.fn() });
    useAgentChat.mockReturnValue({
      messages: [
        { id: "history-1", role: "user", parts: [{ type: "text", text: "persisted message" }] },
        {
          id: "history-2",
          role: "assistant",
          parts: [
            {
              type: "tool-get_swap_quote",
              state: "output-available",
              output: { message: "Raw tool output that Think must interpret." },
            },
            { type: "text", text: "Think's interpreted answer." },
          ],
        },
      ],
      isStreaming: false,
      sendMessage: vi.fn(),
      stop: vi.fn(),
    });

    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      await import("../src/frontend/think-chat.jsx");
    });
    const inputArea = document.getElementById("input-area");
    expect(inputArea.style.display).not.toBe("none");

    window.dispatchEvent(new Event("rigoblock:send"));
    window.dispatchEvent(new Event("rigoblock:send"));
    expect(appendMessage).not.toHaveBeenCalled();
    expect(inputArea.style.display).not.toBe("none");

    await act(async () => {
      window.dispatchEvent(new CustomEvent("rigoblock:conversation", { detail: "chat-1" }));
    });
    expect(inputArea.style.display).not.toBe("none");
    expect(useAgentChat.mock.calls[0][0].getInitialMessages).toBeUndefined();
    expect(appendMessage).toHaveBeenCalledWith("user", "persisted message");
    expect(appendMessage).toHaveBeenCalledWith("assistant", "Think's interpreted answer.");
    expect(appendMessage).not.toHaveBeenCalledWith("assistant", "Raw tool output that Think must interpret.");

    const input = document.getElementById("input");
    input.value = "new request";
    await act(async () => {
      window.dispatchEvent(new Event("rigoblock:send"));
    });
    expect(document.getElementById("thinking-indicator")?.textContent).toBe("Analyzing...");

    await act(async () => {
      await useAgentChat.mock.calls[0][0].onTurnEnd({
        outcome: "completed",
        replay: false,
        requestId: "turn-1",
      });
    });
    expect(call).toHaveBeenCalledWith("getBrowserResponse", ["turn-1"]);
    expect(handleChatResponse).toHaveBeenCalledWith({ reply: "ok" });
    expect(document.getElementById("thinking-indicator")).toBeNull();
  });
});
