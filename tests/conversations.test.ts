import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { conversations } from "../src/routes/conversations.js";
import type { AppVariables, Env } from "../src/types.js";

const agent = vi.hoisted(() => ({
  getMessages: vi.fn(async () => [
    { id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] },
    { id: "a1", role: "assistant", parts: [{ type: "text", text: "world" }] },
  ]),
  clearMessages: vi.fn(async () => undefined),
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

    const messages = await app.request(`/api/conversations/${metadata.id}/messages`, undefined, env);
    expect(await messages.json()).toEqual({
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "world" },
      ],
    });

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
});
