import { describe, expect, it, vi } from "vitest";
import { app } from "../src/index.js";
import type { Env } from "../src/types.js";

function environment(agentFetch = vi.fn(async (_request: Request) => Response.json({ ok: true }))) {
  return {
    env: {
      KV: {},
      TELEGRAM_WEBHOOK_SECRET: "test-secret",
      RIGOBLOCK_AGENT: {
        idFromName: () => "root",
        get: () => ({ fetch: agentFetch, __unsafe_ensureInitialized: async () => {} }),
      },
    } as unknown as Env,
    agentFetch,
  };
}

describe("Think channel routing", () => {
  it("serves Telegram bot information", async () => {
    const { env } = environment();
    env.TELEGRAM_BOT_USERNAME = "RigoVibeBot";
    const response = await app.request("/api/telegram/bot-info", {}, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ username: "RigoVibeBot", url: "https://t.me/RigoVibeBot" });
  });

  it("rejects unauthenticated browser agent connections", async () => {
    const { env } = environment();
    const response = await app.request("/agents/rigoblock-agent/chat:abc", {}, env);
    expect(response.status).toBe(401);
  });

  it("verifies pairing commands before consuming them", async () => {
    const { env, agentFetch } = environment();
    const response = await app.request("/messengers/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "wrong" },
      body: JSON.stringify({ message: { text: "/start ABC123", chat: { id: 1 }, from: { id: 2 } } }),
    }, env);
    expect(response.status).toBe(401);
    expect(agentFetch).not.toHaveBeenCalled();
  });

  it("forwards ordinary Telegram messages to the root Think agent with an unread body", async () => {
    const { env, agentFetch } = environment(vi.fn(async (request: Request) => {
      const update = await request.json() as { message: { text: string } };
      return Response.json({ text: update.message.text });
    }));
    const response = await app.request("/messengers/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: { text: "Show my vault", chat: { id: 1 }, from: { id: 2 } } }),
    }, env);
    expect(await response.json()).toEqual({ text: "Show my vault" });
    expect(agentFetch).toHaveBeenCalledOnce();
  });
});
