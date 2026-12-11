// @vitest-environment jsdom
// @ts-nocheck

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../public/frontend/state.js", () => ({
  apiHeaders: () => ({ "X-Session-Token": "session" }),
  lastEventTimestamp: 0,
  setLastEventTimestamp: vi.fn(),
  currentChainId: 8453,
  captureSessionToken: vi.fn(),
  clearSessionToken: vi.fn(),
}));
vi.mock("../public/frontend/session.js", () => ({ ensureOperatorSession: vi.fn(async () => {}) }));
vi.mock("../public/frontend/x402.js", () => ({ fetchWithPayment: vi.fn() }));

import { fetchAgentBalance } from "../public/frontend/api.js";

describe("agent balance requests", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the active chain and scopes cached requests by chain", async () => {
    const fetchMock = vi.fn(async () => Response.json({ balance: "1" }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchAgentBalance("0x2222222222222222222222222222222222222222");
    await fetchAgentBalance("0x2222222222222222222222222222222222222222");
    await fetchAgentBalance("0x2222222222222222222222222222222222222222", 1);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain("chainId=8453");
    expect(fetchMock.mock.calls[1][0]).toContain("chainId=1");
  });
});
