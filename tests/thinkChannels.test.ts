import { describe, expect, it, vi } from "vitest";
import { app, RigoblockThink as ExportedThink } from "../src/index.js";
import type { Env } from "../src/types.js";
import { createValidTestEnv } from "./testEnv.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { buildAuthMessage } from "../src/services/auth.js";

function environment(agentFetch = vi.fn(async (_request: Request) => Response.json({ ok: true }))) {
  return {
    env: createValidTestEnv({
      TELEGRAM_WEBHOOK_SECRET: "test-secret",
      RIGOBLOCK_AGENT: {
        idFromName: () => "root",
        get: () => ({ fetch: agentFetch, __unsafe_ensureInitialized: async () => {} }),
      } as unknown as NonNullable<Env["RIGOBLOCK_AGENT"]>,
    }),
    agentFetch,
  };
}

describe("Think channel routing", () => {
  it("exports the root class under the name required by Think sub-agent bootstrap", () => {
    expect(ExportedThink.name).toBe("RigoblockThink");
  });

  it("returns a visible 503 with missing configuration names before serving any route", async () => {
    const env = createValidTestEnv({ PUBLIC_ORIGIN: undefined, UNISWAP_API_KEY: undefined });
    const response = await app.request("/api/health", {}, env);
    const body = await response.json() as { error: string; detail: string };

    expect(response.status).toBe(503);
    expect(body.error).toBe("Invalid deployment configuration");
    expect(body.detail).toContain("PUBLIC_ORIGIN");
    expect(body.detail).toContain("UNISWAP_API_KEY");
  });

  it("shows a browser-visible configuration page instead of raw API JSON", async () => {
    const env = createValidTestEnv({ TELEGRAM_BOT_TOKEN: undefined });
    const response = await app.request("/", { headers: { accept: "text/html" } }, env);
    const body = await response.text();

    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(body).toContain("Rigoblock Trader cannot start");
    expect(body).toContain("TELEGRAM_BOT_TOKEN");
  });

  it("fails visibly instead of disabling Telegram when the bot username is missing", async () => {
    const { env, agentFetch } = environment();
    env.TELEGRAM_BOT_USERNAME = undefined;
    const response = await app.request("/messengers/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: { text: "Show my vault", chat: { id: 1 }, from: { id: 2 } } }),
    }, env);

    expect(response.status).toBe(503);
    expect(((await response.json()) as { detail: string }).detail).toContain("TELEGRAM_BOT_USERNAME");
    expect(agentFetch).not.toHaveBeenCalled();
  });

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

  it("rejects authenticated requests for a different agent namespace", async () => {
    const { env, agentFetch } = environment();
    const store = new Map<string, string>();
    env.KV = {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => { store.set(key, value); },
      delete: async (key: string) => { store.delete(key); },
    } as unknown as KVNamespace;
    const account = privateKeyToAccount(generatePrivateKey());
    const timestamp = Date.now();
    const signature = await account.signMessage({ message: buildAuthMessage(account.address, timestamp) });

    const response = await app.request("/agents/rigoblock-think/chat:abc", {
      headers: {
        "x-operator-address": account.address,
        "x-auth-signature": signature,
        "x-auth-timestamp": String(timestamp),
      },
    }, env);

    expect(response.status).toBe(403);
    expect(agentFetch).not.toHaveBeenCalled();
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

  it("answers plain /start from pairing state without invoking Think", async () => {
    const { env, agentFetch } = environment();
    const telegramFetch = vi.fn(async (_input: unknown, _init?: RequestInit) => Response.json({ ok: true, result: {} }));
    vi.stubGlobal("fetch", telegramFetch);
    try {
      const response = await app.request("/messengers/telegram/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "test-secret" },
        body: JSON.stringify({ message: { text: "/start", chat: { id: 1 }, from: { id: 2 } } }),
      }, env);
      expect(response.status).toBe(200);
      expect(agentFetch).not.toHaveBeenCalled();
      const init = telegramFetch.mock.calls[0]?.[1];
      expect(String(init?.body)).toContain("Telegram is not linked");
    } finally {
      vi.unstubAllGlobals();
    }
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
