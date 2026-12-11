import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  session: "session-token" as string | null,
  clearSessionToken: vi.fn(),
  ensureOperatorSession: vi.fn(),
}));

vi.mock("../public/frontend/state.js", () => ({
  apiHeaders: () => ({}),
  connectedAddress: "0x1111111111111111111111111111111111111111",
  authSignature: null,
  authTimestamp: null,
  lastEventTimestamp: 0,
  currentChainId: 1,
  setLastEventTimestamp: vi.fn(),
  captureSessionToken: vi.fn(),
  clearSessionToken: state.clearSessionToken,
  getSessionToken: () => state.session,
}));

vi.mock("../public/frontend/x402.js", () => ({ fetchWithPayment: vi.fn() }));
vi.mock("../public/frontend/session.js", () => ({ ensureOperatorSession: state.ensureOperatorSession }));

// @ts-expect-error The browser module is plain JavaScript.
import { fetchAgentBalance } from "../public/frontend/api.js";

describe("frontend authenticated requests", () => {
  beforeEach(() => {
    state.session = "session-token";
    state.clearSessionToken.mockClear();
    state.ensureOperatorSession.mockReset().mockResolvedValue(undefined);
    vi.unstubAllGlobals();
  });

  it("does not call billing status endpoints without credentials", async () => {
    state.ensureOperatorSession.mockRejectedValue(new Error("Connect your wallet first."));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchAgentBalance("0xvault")).rejects.toThrow("Connect your wallet first.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent balance requests", async () => {
    const fetchMock = vi.fn(async () => Response.json({ balance: "1" }));
    vi.stubGlobal("fetch", fetchMock);
    const [first, second] = await Promise.all([
      fetchAgentBalance("0xvault"),
      fetchAgentBalance("0xvault"),
    ]);
    expect(first).toEqual({ balance: "1" });
    expect(second).toEqual({ balance: "1" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("clears an expired session instead of repeating the request", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Session expired" }, { status: 401 })));
    expect(await fetchAgentBalance("0xvault-expired")).toBeNull();
    expect(state.clearSessionToken).toHaveBeenCalledOnce();
  });
});
