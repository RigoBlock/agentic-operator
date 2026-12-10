import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { conversations, recordConversationTitle } from "../src/routes/conversations.js";
import type { AppVariables, Env } from "../src/types.js";

const agent = vi.hoisted(() => ({
  clearMessages: vi.fn(async () => undefined),
  getMessages: vi.fn(async (): Promise<any[]> => []),
  getRecentHistory: vi.fn(async (): Promise<{ messages: any[] }> => ({ messages: [] })),
  setOperator: vi.fn(async () => undefined),
}));

vi.mock("../src/agent/chatTurn.js", () => ({
  getConversationAgent: () => agent,
}));

function createApp() {
  const values = new Map<string, string>();
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  app.use("*", async (c, next) => {
    c.set("operatorAuth", {
      address: "0x1111111111111111111111111111111111111111",
      signature: "0x1234",
      timestamp: Date.now(),
    });
    await next();
  });
  app.route("/api/conversations", conversations);
  const env = {
    KV: {
      get: async (key: string, type?: string) => {
        const value = values.get(key);
        return type === "json" && value !== undefined ? JSON.parse(value) : value;
      },
      put: async (key: string, value: string) => { values.set(key, value); },
      delete: async (key: string) => { values.delete(key); },
    },
  } as unknown as Env;
  return { app, values, env };
}

describe("conversation lifecycle", () => {
  beforeEach(() => {
    agent.clearMessages.mockClear();
    agent.getMessages.mockReset().mockResolvedValue([]);
    agent.getRecentHistory.mockReset().mockResolvedValue({ messages: [] });
  });

  it("creates, reads, updates, and deletes a Think conversation", async () => {
    const { app, values, env } = createApp();
    const created = await app.request("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ title: "Rebalance", preset: "crosschain" }),
    }, env);
    expect(created.status).toBe(201);
    const metadata = await created.json() as { id: string; title: string };
    expect(metadata.title).toBe("Rebalance");

    const listed = await app.request("/api/conversations", undefined, env);
    expect((await listed.json() as { conversations: unknown[] }).conversations).toHaveLength(1);

    const updated = await app.request(`/api/conversations/${metadata.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "NAV sync", model: "test-model" }),
    }, env);
    expect((await updated.json() as { title: string; model: string }).title).toBe("NAV sync");

    const deleted = await app.request(`/api/conversations/${metadata.id}`, { method: "DELETE" }, env);
    expect(deleted.status).toBe(200);
    expect(agent.clearMessages).toHaveBeenCalledOnce();
    expect(values.size).toBe(1);
    expect(JSON.parse([...values.values()][0])).toEqual([]);
  });

  it("uses the first prompt as the conversation title", async () => {
    const { app, env } = createApp();
    const created = await app.request("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ title: "Trading chat", preset: "trading" }),
    }, env);
    const { id } = await created.json() as any;

    await recordConversationTitle(env, "0x1111111111111111111111111111111111111111", id, "show my lighter positions");

    const listed = await app.request("/api/conversations", undefined, env);
    expect((await listed.json() as any).conversations[0].title).toBe("show my lighter positions");
  });

  it("reuses an empty conversation instead of creating duplicate metadata", async () => {
    const { app, env } = createApp();
    const first = await app.request("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ title: "Trading chat", preset: "trading" }),
    }, env);
    const second = await app.request("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ title: "Trading chat", preset: "trading" }),
    }, env);

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect((await first.json() as any).id).toBe((await second.json() as any).id);
    expect((await (await app.request("/api/conversations", undefined, env)).json() as any).conversations).toHaveLength(1);
  });

  it("creates a new conversation when the existing one has messages", async () => {
    const { app, env } = createApp();
    const first = await app.request("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ title: "Trading chat", preset: "trading" }),
    }, env);
    agent.getMessages.mockResolvedValue([{ id: "user-1", role: "user", parts: [{ type: "text", text: "hello" }] }]);
    const second = await app.request("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ title: "Trading chat", preset: "trading" }),
    }, env);

    expect(second.status).toBe(201);
    expect((await first.json() as any).id).not.toBe((await second.json() as any).id);
    expect((await (await app.request("/api/conversations", undefined, env)).json() as any).conversations).toHaveLength(2);
  });

  it("prunes only duplicate empty histories when listing conversations", async () => {
    const { app, env } = createApp();
    await app.request("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ title: "Trading chat", preset: "trading" }),
    }, env);
    agent.getMessages.mockResolvedValue([{ id: "user-1", role: "user", parts: [{ type: "text", text: "hello" }] }]);
    await app.request("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ title: "Trading chat", preset: "trading" }),
    }, env);
    agent.getMessages.mockResolvedValue([]);

    const response = await app.request("/api/conversations", undefined, env);
    expect((await response.json() as any).conversations).toHaveLength(1);
  });
});
