// @vitest-environment jsdom
// @ts-nocheck

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../public/frontend/state.js", () => ({
  apiHeaders: () => ({}),
  connectedAddress: "0x1111111111111111111111111111111111111111",
  currentChainId: 1,
  currentConversationId: null,
  getSavedConversationId: () => null,
  setCurrentConversationId: vi.fn(),
  vaultInput: { value: "" },
}));
vi.mock("../public/frontend/session.js", () => ({ ensureOperatorSession: vi.fn(async () => {}) }));
vi.mock("../public/frontend/settings.js", () => ({ getAiRequestParams: () => ({}) }));

import { createConversation, restoreConversations } from "../public/frontend/conversations.js";

describe("conversation creation", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it("deduplicates simultaneous empty-chat creation", async () => {
    const fetchMock = vi.fn(async (_url, options = {}) => {
      if ((options.method || "GET") === "POST") {
        return Response.json({ id: "chat-1", title: "Trading chat" }, { status: 201 });
      }
      return Response.json({ conversations: [{ id: "chat-1", title: "Trading chat" }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const [first, second, third] = await Promise.all([
      createConversation(),
      createConversation(),
      createConversation(),
    ]);
    expect(first.id).toBe("chat-1");
    expect(second.id).toBe("chat-1");
    expect(third.id).toBe("chat-1");
    expect(fetchMock.mock.calls.filter(([, options]) => options.method === "POST")).toHaveLength(1);
  });

  it("does not create a chat when restored history is empty", async () => {
    const fetchMock = vi.fn(async () => Response.json({ conversations: [] }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await restoreConversations()).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]?.method || "GET").toBe("GET");
  });
});
