// @vitest-environment jsdom
// @ts-nocheck

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../public/frontend/state.js", () => ({
  connectedAddress: "0x1111111111111111111111111111111111111111",
  currentChainId: 1,
  vaultInput: { value: "0x2222222222222222222222222222222222222222" },
  CHAIN_NAMES: { 1: "Ethereum" },
  authSignature: "0x1234",
  authTimestamp: 1,
  apiHeaders: () => ({}),
  DEFAULT_TESTNET_CHAIN_ID: 19529,
}));
vi.mock("../public/frontend/chat-ui.js", () => ({ appendMessage: vi.fn() }));

import {
  disableNavShieldThreshold,
  restoreTradeSettings,
} from "../public/frontend/settings.js";

function renderSettings() {
  document.body.innerHTML = `
    <input id="slippage-input" />
    <input id="swap-shield-tolerance" />
    <input id="swap-shield-reset" />
    <span id="swap-shield-timer"></span>
    <input id="nav-shield-threshold" />
    <button id="nav-shield-reset"></button>
    <button id="nav-shield-disable"></button>
    <span id="nav-shield-status"></span>
    <input id="sync-tolerance" />
    <input id="inference-daily-limit" />
    <p id="settings-error" hidden></p>
  `;
}

describe("Settings behavior", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    renderSettings();
  });

  it("restores all trading fields without null accesses", () => {
    expect(() => restoreTradeSettings()).not.toThrow();
    expect(document.getElementById("slippage-input").value).toBe("1");
    expect(document.getElementById("inference-daily-limit").value).toBe("10");
  });

  it("disables NAV Shield and shows the result inside Settings", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await disableNavShieldThreshold();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(document.getElementById("nav-shield-threshold").value).toBe("0");
    expect(document.getElementById("settings-error").hidden).toBe(false);
    expect(document.getElementById("settings-error").textContent).toContain("temporarily disabled");
    expect(document.getElementById("nav-shield-status").style.display).toBe("inline");
  });
});
