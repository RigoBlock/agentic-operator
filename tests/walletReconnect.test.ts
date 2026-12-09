// @vitest-environment jsdom
// @ts-nocheck

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  address: null as string | null,
  providers: [] as Array<{ info: { rdns: string; name: string; icon: string }; provider: unknown }>,
}));

vi.mock("../public/frontend/state.js", () => ({
  discoveredProviders: state.providers,
  activeProvider: null,
  setActiveProvider: vi.fn(),
  get connectedAddress() { return state.address; },
  setConnectedAddress: vi.fn((value) => { state.address = value; }),
  authSignature: null,
  authTimestamp: null,
  setAuthSignature: vi.fn(),
  setAuthTimestamp: vi.fn(),
  providerListenersAttached: false,
  setProviderListenersAttached: vi.fn(),
  setExecutionMode: vi.fn(),
  setDelegationState: vi.fn(),
  vaultInput: { value: "" },
  CHAIN_NAMES: { 1: "Ethereum" },
  TESTNET_CHAINS_LIST: [],
  setPendingTx: vi.fn(),
  setCurrentChainId: vi.fn(),
  setChainDetails: vi.fn(),
  getChainDetails: vi.fn(),
  getSessionToken: vi.fn(() => "session"),
}));
vi.mock("../public/frontend/chat-ui.js", () => ({ appendMessage: vi.fn() }));

describe("wallet auto-reconnect", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.address = null;
    state.providers = [];
    localStorage.clear();
    localStorage.setItem("rigoblock_last_provider", "injected");
    document.body.innerHTML = `
      <div id="wallet-list"></div>
      <div id="wallet-divider"></div>
      <span id="wallet-addr"></span>
      <button id="connect-btn"></button>
    `;
    window.restoreConversations = vi.fn(async () => true);
    window.validateVault = vi.fn(async () => undefined);
    window.refreshDelegationStatus = vi.fn(async () => undefined);
    window.ethereum = {
      request: vi.fn(async () => ["0x1111111111111111111111111111111111111111"]),
      on: vi.fn(),
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("restores conversations after reconnecting the wallet", async () => {
    await import("../public/frontend/wallet.js");
    await vi.advanceTimersByTimeAsync(500);
    await vi.runAllTicks();

    expect(state.address).toBe("0x1111111111111111111111111111111111111111");
    expect(window.restoreConversations).toHaveBeenCalledOnce();
  });
});
