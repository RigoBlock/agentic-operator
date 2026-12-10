// @vitest-environment jsdom
// @ts-nocheck

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const headers = { "X-Session-Token": "session", "X-Device-Id": "device" };
const appState = vi.hoisted(() => ({ delegationState: null }));
const ensureSession = vi.hoisted(() => vi.fn());

vi.mock("../public/frontend/state.js", () => ({
  connectedAddress: "0x1111111111111111111111111111111111111111",
  authSignature: null,
  authTimestamp: null,
  executionMode: "manual",
  autoExecuteMode: "confirm",
  get delegationState() { return appState.delegationState; },
  setExecutionMode: vi.fn(),
  setAutoExecuteMode: vi.fn(),
  setDelegationState: vi.fn((value) => { appState.delegationState = value; }),
  vaultInput: { value: "0x2222222222222222222222222222222222222222" },
  CHAIN_NAMES: { 1: "Ethereum", 8453: "Base", 42161: "Arbitrum" },
  escapeHtml: (value) => String(value),
  apiHeaders: () => headers,
  currentChainId: 1,
  MAINNET_CHAINS_LIST: [
    { id: 1, name: "Ethereum" },
    { id: 8453, name: "Base" },
    { id: 42161, name: "Arbitrum" },
  ],
  copyToClipboard: vi.fn(),
}));
vi.mock("../public/frontend/api.js", () => ({
  fetchDelegationStatus: vi.fn(),
  fetchAgentBalance: vi.fn(),
}));
vi.mock("../public/frontend/session.js", () => ({ ensureOperatorSession: ensureSession }));

import { refreshDelegationStatus } from "../public/frontend/delegation-status.js";

describe("delegation status authentication", () => {
  beforeEach(() => {
    appState.delegationState = null;
    ensureSession.mockReset().mockResolvedValue(undefined);
    document.documentElement.innerHTML = readFileSync(join(__dirname, "../public/index.html"), "utf8");
    vi.unstubAllGlobals();
  });

  it("sends credentials and renders the owner Telegram pairing state", async () => {
    const fetchMock = vi.fn(async () => Response.json({
      enabled: true,
      isActiveOnChain: true,
      isActiveInKV: true,
      delegatedChains: [1, 8453],
      activeChains: [1, 8453],
      agentAddress: "0xA6f7a3Fffa8974b991d41B75Ec41fBCc3587687B",
      onChainStatus: { undelegatedSelectors: [] },
      allChainsStatus: {
        1: { delegatedCount: 1, missingCount: 0, allDelegated: true },
        8453: { delegatedCount: 1, missingCount: 0, allDelegated: true },
        42161: { delegatedCount: 0, missingCount: 0, allDelegated: false, unavailable: true, error: "RPC unavailable" },
      },
      isOwner: true,
      telegramPaired: true,
    }));
    vi.stubGlobal("fetch", fetchMock);

    await Promise.all([
      refreshDelegationStatus(),
      refreshDelegationStatus(),
      refreshDelegationStatus(),
    ]);

    expect(ensureSession).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toContain("verify=true&allChains=true");
    expect(fetchMock.mock.calls[0][1].headers).toEqual(headers);
    expect(document.getElementById("telegram-section").style.display).not.toBe("none");
    expect(document.getElementById("telegram-status-text").textContent).toBe("Linked");
    expect(document.getElementById("telegram-pair-btn").style.display).toBe("none");
    expect(document.getElementById("telegram-reset-btn").style.display).not.toBe("none");
    expect(document.getElementById("agent-addr").textContent).toBe("Agent: 0xA6f7...687B");

    const chips = document.getElementById("delegation-chain-chips");
    expect(chips.querySelector(".chain-chip.active")?.textContent).not.toContain("unknown");
    expect(chips.querySelector(".chain-chip.unavailable")?.textContent).toContain("Arbitrum (unknown)");
    expect(chips.querySelector(".chain-chip.unavailable")?.getAttribute("title")).toBe("RPC unavailable");
  });
});
