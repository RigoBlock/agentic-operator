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
  externalPayment = false,
  confirmExecution?: boolean,
): Promise<ChatResponse> {
  const agent = getConversationAgent(env, conversationId);
  const source = conversationId ? messages.slice(-1) : messages;
  const input = source.map(toUiMessage).filter((message): message is UIMessage => message !== null);
  return agent.runConfiguredTurn(input, {
    context,
    aiApiKey: context.aiApiKey,
    aiModel: context.aiModel,
    aiBaseUrl: context.aiBaseUrl,
    internalPayment: !!context.operatorVerified && !context.aiApiKey && !externalPayment,
    externalPayment,
    confirmExecution,
  });
}
