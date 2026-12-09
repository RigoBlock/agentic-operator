import type { UIMessage } from "ai";
import type { ChatMessage, ChatResponse, Env, RequestContext } from "../types.js";
import type { RigoblockThink } from "./RigoblockThink.js";

function toUiMessage(message: ChatMessage): UIMessage | null {
  if (message.role !== "user" && message.role !== "assistant") return null;
  return {
    id: crypto.randomUUID(),
    role: message.role,
    parts: [{ type: "text", text: message.content }],
  };
}

export function getConversationAgent(env: Env, conversationId?: string): DurableObjectStub<RigoblockThink> {
  if (!env.RIGOBLOCK_AGENT) throw new Error("RIGOBLOCK_AGENT binding is required for Think chat");
  const name = conversationId ? `chat:${conversationId}` : `request:${crypto.randomUUID()}`;
  return env.RIGOBLOCK_AGENT.get(env.RIGOBLOCK_AGENT.idFromName(name)) as DurableObjectStub<RigoblockThink>;
}

export async function runThinkChat(
  env: Env,
  messages: ChatMessage[],
  context: RequestContext,
  conversationId?: string,
): Promise<ChatResponse> {
  const agent = getConversationAgent(env, conversationId);
  await agent.configureTurn({
    context,
    aiApiKey: context.aiApiKey,
    aiModel: context.aiModel,
    aiBaseUrl: context.aiBaseUrl,
  });
  const source = conversationId ? messages.slice(-1) : messages;
  const input = source.map(toUiMessage).filter((message): message is UIMessage => message !== null);
  await agent.saveMessages(input);
  return agent.getBrowserResponse();
}
