import type { UIMessage } from "ai";
import type { ChatMessage, ChatResponse, Env, RequestContext } from "../types.js";
import type { RigoblockThink, ThinkTurnArtifacts } from "./RigoblockThink.js";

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
  const result = await agent.saveMessages(input);
  const artifacts = await agent.getTurnArtifacts() as ThinkTurnArtifacts;
  const message = (await agent.getMessages() as UIMessage[])
    .filter((item) => item.role === "assistant").at(-1);
  return {
    reply: result.error || (message ? await agent.replyFromParts(message.parts) : "The agent could not complete this turn."),
    toolCalls: artifacts.toolCalls,
    transaction: artifacts.transactions.at(-1),
    transactions: artifacts.transactions.length ? artifacts.transactions : undefined,
    chainSwitch: artifacts.chainSwitch,
    suggestions: artifacts.suggestions,
    metadata: artifacts.metadata,
    dexProvider: artifacts.dexProvider,
    modelsUsed: artifacts.modelsUsed,
    finalModel: artifacts.finalModel,
    usage: artifacts.usage,
  };
}
