// @vitest-environment jsdom
// @ts-nocheck

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";

const createConversation = vi.hoisted(() => vi.fn());
const sendMessage = vi.hoisted(() => vi.fn());
const ensureChatCredits = vi.hoisted(() => vi.fn(async () => true));
const useAgentChat = vi.hoisted(() => vi.fn());

vi.mock("agents/react", () => ({
  useAgent: () => ({ connectionError: null, call: vi.fn(async () => ({})), close: vi.fn() }),
}));
vi.mock("@cloudflare/think/react", () => ({
  useAgentChat: useAgentChat.mockReturnValue({ messages: [], isStreaming: false, sendMessage, stop: vi.fn() }),
}));
vi.mock("../src/frontend/conversations-ui.jsx", () => ({ ConversationSidebar: () => null }));
vi.mock("/frontend/conversations.js", () => ({ createConversation }));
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
  setCurrentChainId: vi.fn(),
  CHAIN_NAMES: { 1: "Ethereum" },
  TESTNET_CHAINS_LIST: [],
}));
vi.mock("/frontend/chat-ui.js", () => ({ appendMessage: vi.fn() }));
vi.mock("/frontend/settings.js", () => ({
  getAiRequestParams: () => ({}),
  getSlippageBps: () => 100,
  slippageOverrideKey: () => "slippage",
  applyTestnetState: vi.fn(),
}));
vi.mock("/frontend/wallet.js", () => ({ openWalletPicker: vi.fn() }));
vi.mock("/frontend/session.js", () => ({ ensureOperatorSession: vi.fn(async () => {}) }));
vi.mock("/frontend/payment-ui.js", () => ({ ensureChatCredits }));
vi.mock("/frontend/chat-transactions.js", () => ({ handleChatResponse: vi.fn() }));
vi.mock("/frontend/delegation-status.js", () => ({ refreshDelegationStatus: vi.fn(), syncExecutionMode: vi.fn() }));
vi.mock("/frontend/tx-modal.js", () => ({ showTransactionModal: vi.fn() }));
vi.mock("/frontend/api.js", () => ({ fetchAgentBalance: vi.fn() }));
vi.mock("../src/frontend/turn-actions.js", () => ({ executeStoredOperation: vi.fn(), cancelStoredOperation: vi.fn() }));

describe("prompt-first conversation creation", () => {
  it("creates and selects one chat, then sends the initial prompt through Think", async () => {
    document.documentElement.innerHTML = readFileSync(join(__dirname, "../public/index.html"), "utf8");
    window.updateOnboardingVisibility = vi.fn();
    createConversation.mockImplementation(async () => {
      const id = "chat-1";
      window.dispatchEvent(new CustomEvent("rigoblock:conversation", { detail: id }));
      return { id };
    });
    const input = document.getElementById("input");
    input.value = "test new chat";
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      await import("../src/frontend/think-chat.jsx");
    });

    await act(async () => {
      window.dispatchEvent(new Event("rigoblock:send"));
    });
    await act(async () => {});

    expect(ensureChatCredits).toHaveBeenCalledTimes(2);
    expect(createConversation).toHaveBeenCalledOnce();
    expect(createConversation).toHaveBeenCalledWith({ title: "test new chat" });
    expect(sendMessage).toHaveBeenCalledWith({ text: "test new chat" });
    expect(input.value).toBe("");
    expect(document.getElementById("chat").textContent).toContain("Analyzing…");

    await act(async () => {
      await useAgentChat.mock.calls[0][0].onTurnEnd({
        outcome: "completed",
        replay: false,
        requestId: "turn-1",
      });
    });
    expect(document.getElementById("chat").textContent).not.toContain("Analyzing…");
  });
});
