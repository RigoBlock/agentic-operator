import { Hono } from "hono";
import type { UIMessage } from "ai";
import type { AppVariables, ChatMessage, Env } from "../types.js";
import { getConversationAgent } from "../agent/chatTurn.js";

interface ConversationMetadata {
  id: string;
  title: string;
  preset: string;
  model?: string;
  vaultAddress?: string;
  chainId?: number;
  createdAt: number;
  updatedAt: number;
  preview?: string;
}

const conversations = new Hono<{ Bindings: Env; Variables: AppVariables }>();

function operatorFrom(c: { get: (key: string) => unknown }): string | null {
  const auth = c.get("operatorAuth") as { address?: string } | undefined;
  return auth?.address?.toLowerCase() || null;
}

function indexKey(operator: string): string {
  return `conv-index:${operator}`;
}

async function loadIndex(env: Env, operator: string): Promise<ConversationMetadata[]> {
  const raw = await env.KV.get<ConversationMetadata[]>(indexKey(operator), "json");
  return Array.isArray(raw) ? raw : [];
}

async function saveIndex(env: Env, operator: string, records: ConversationMetadata[]): Promise<void> {
  await env.KV.put(indexKey(operator), JSON.stringify(records));
}

export async function recordConversationTurn(
  env: Env,
  operatorAddress: string | undefined,
  conversationId: string | undefined,
  preview: string,
): Promise<void> {
  if (!operatorAddress || !conversationId) return;
  const operator = operatorAddress.toLowerCase();
  const records = await loadIndex(env, operator);
  const index = records.findIndex((record) => record.id === conversationId);
  if (index < 0) return;
  records[index] = {
    ...records[index],
    updatedAt: Date.now(),
    preview: preview.slice(0, 160),
  };
  await saveIndex(env, operator, records);
}

function toChatMessages(messages: UIMessage[]): ChatMessage[] {
  return messages.flatMap((message) => {
    const content = message.parts
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("")
      .trim();
    return content ? [{ role: message.role, content }] : [];
  });
}

conversations.get("/", async (c) => {
  const operator = operatorFrom(c);
  if (!operator) return c.json({ error: "Authentication required" }, 401);
  const records = await loadIndex(c.env, operator);
  records.sort((a, b) => b.updatedAt - a.updatedAt);
  return c.json({ conversations: records });
});

conversations.post("/", async (c) => {
  const operator = operatorFrom(c);
  if (!operator) return c.json({ error: "Authentication required" }, 401);
  const body = await c.req.json().catch(() => ({})) as {
    title?: string;
    preset?: string;
    model?: string;
    vaultAddress?: string;
    chainId?: number;
  };
  const now = Date.now();
  const record: ConversationMetadata = {
    id: crypto.randomUUID(),
    title: body.title?.trim().slice(0, 100) || "New chat",
    preset: body.preset || "trading",
    model: body.model,
    vaultAddress: body.vaultAddress,
    chainId: body.chainId,
    createdAt: now,
    updatedAt: now,
  };
  const records = await loadIndex(c.env, operator);
  records.push(record);
  await saveIndex(c.env, operator, records);
  return c.json(record, 201);
});

conversations.get("/:id/messages", async (c) => {
  const operator = operatorFrom(c);
  if (!operator) return c.json({ error: "Authentication required" }, 401);
  const records = await loadIndex(c.env, operator);
  if (!records.some((record) => record.id === c.req.param("id"))) {
    return c.json({ error: "Conversation not found" }, 404);
  }
  const agent = getConversationAgent(c.env, c.req.param("id"));
  const messages = await agent.getMessages() as UIMessage[];
  return c.json({ messages: toChatMessages(messages) });
});

conversations.patch("/:id", async (c) => {
  const operator = operatorFrom(c);
  if (!operator) return c.json({ error: "Authentication required" }, 401);
  const body = await c.req.json().catch(() => ({})) as { title?: string; model?: string };
  const records = await loadIndex(c.env, operator);
  const index = records.findIndex((record) => record.id === c.req.param("id"));
  if (index < 0) return c.json({ error: "Conversation not found" }, 404);
  if (body.title !== undefined) records[index].title = body.title.trim().slice(0, 100) || "New chat";
  if (body.model !== undefined) records[index].model = body.model || undefined;
  records[index].updatedAt = Date.now();
  await saveIndex(c.env, operator, records);
  return c.json(records[index]);
});

conversations.delete("/:id", async (c) => {
  const operator = operatorFrom(c);
  if (!operator) return c.json({ error: "Authentication required" }, 401);
  const records = await loadIndex(c.env, operator);
  const remaining = records.filter((record) => record.id !== c.req.param("id"));
  if (remaining.length === records.length) return c.json({ error: "Conversation not found" }, 404);
  const agent = getConversationAgent(c.env, c.req.param("id"));
  await agent.clearMessages();
  await saveIndex(c.env, operator, remaining);
  return c.json({ ok: true });
});

export { conversations };
