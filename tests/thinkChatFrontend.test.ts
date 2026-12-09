// @vitest-environment jsdom
// @ts-nocheck

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";

const appendMessage = vi.hoisted(() => vi.fn());
const useAgent = vi.hoisted(() => vi.fn());
const useAgentChat = vi.hoisted(() => vi.fn());

vi.mock("agents/react", () => ({ useAgent }));
vi.mock("@cloudflare/think/react", () => ({ useAgentChat }));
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
vi.mock("/frontend/chat-transactions.js", () => ({ handleChatResponse: vi.fn() }));

describe("Think empty conversation state", () => {
  it("hides the input until a conversation is selected and never appends repeated warnings", async () => {
    document.documentElement.innerHTML = readFileSync(join(__dirname, "../public/index.html"), "utf8");
    window.updateOnboardingVisibility = vi.fn();
    useAgent.mockReturnValue({ connectionError: null, call: vi.fn(), close: vi.fn() });
    useAgentChat.mockReturnValue({
      messages: [{ id: "history-1", role: "user", parts: [{ type: "text", text: "persisted message" }] }],
      isStreaming: false,
      sendMessage: vi.fn(),
      stop: vi.fn(),
    });

    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      await import("../src/frontend/think-chat.jsx");
    });
    const inputArea = document.getElementById("input-area");
    expect(inputArea.style.display).toBe("none");

    window.dispatchEvent(new Event("rigoblock:send"));
    window.dispatchEvent(new Event("rigoblock:send"));
    expect(appendMessage).not.toHaveBeenCalled();
    expect(inputArea.style.display).toBe("none");

    await act(async () => {
      window.dispatchEvent(new CustomEvent("rigoblock:conversation", { detail: "chat-1" }));
    });
    expect(inputArea.style.display).not.toBe("none");
    expect(useAgentChat.mock.calls[0][0].getInitialMessages).toBeUndefined();
    expect(appendMessage).toHaveBeenCalledWith("user", "persisted message");
  });
});
