import type { UIMessage } from "ai";
import type { RunTurnStream, RunTurnWait, TurnResult } from "@cloudflare/think";
import { RpcTarget } from "cloudflare:workers";
import type { StreamEvent } from "../types.js";
import type {
  ChatMessage,
  ChatResponse,
  Env,
  RequestContext,
} from "../types.js";
import type { RigoblockAgent, ThinkTurnArtifacts } from "./RigoblockAgent.js";

function toUiMessage(message: ChatMessage): UIMessage | null {
  if (message.role !== "user" && message.role !== "assistant") return null;
  return {
    id: crypto.randomUUID(),
    role: message.role,
    parts: [{ type: "text", text: message.content }],
  };
}

export function getConversationAgent(env: Env, conversationId?: string): DurableObjectStub<RigoblockAgent> {
  if (!env.RIGOBLOCK_AGENT) {
    throw new Error("RIGOBLOCK_AGENT Durable Object binding is required for Think chat");
  }
  const name = conversationId ? `chat:${conversationId}` : `request:${crypto.randomUUID()}`;
  return env.RIGOBLOCK_AGENT.get(env.RIGOBLOCK_AGENT.idFromName(name)) as DurableObjectStub<RigoblockAgent>;
}

class ThinkStreamBridge extends RpcTarget {
  private text = "";
  private reasoning = "";
  error?: string;

  constructor(private readonly emit: (event: StreamEvent) => void) {
    super();
  }

  onStart(): void {
    this.emit({ type: "status", message: "Analyzing request..." });
  }

  onEvent(json: string): void {
    const chunk = JSON.parse(json) as {
      type: string;
      text?: string;
      delta?: string;
      toolName?: string;
      input?: unknown;
      output?: unknown;
    };
    if (chunk.type === "text-delta") {
      this.text += chunk.delta ?? chunk.text ?? "";
      this.emit({ type: "text", content: this.text });
    } else if (chunk.type === "reasoning-delta") {
      this.reasoning += chunk.delta ?? chunk.text ?? "";
      this.emit({ type: "reasoning", content: this.reasoning });
    } else if (chunk.type === "tool-call" && chunk.toolName) {
      this.emit({ type: "tool_call", name: chunk.toolName, arguments: (chunk.input || {}) as Record<string, unknown> });
    } else if (chunk.type === "tool-result" && chunk.toolName) {
      const result = typeof chunk.output === "string" ? chunk.output : JSON.stringify(chunk.output);
      this.emit({ type: "tool_result", name: chunk.toolName, result });
    }
  }

  onDone(): void {}

  onError(error: string): void {
    this.error = error;
  }

  onInterrupted(): void {
    this.emit({ type: "status", message: "Recovering the interrupted turn..." });
  }
}

export async function runThinkChat(
  env: Env,
  messages: ChatMessage[],
  ctx: RequestContext,
  conversationId?: string,
  onStreamEvent?: (event: StreamEvent) => void,
): Promise<ChatResponse> {
  const agent = getConversationAgent(env, conversationId);
  await agent.configureTurn({
    context: ctx,
    aiApiKey: ctx.aiApiKey,
    aiModel: ctx.aiModel,
    aiBaseUrl: ctx.aiBaseUrl,
  });

  const source = conversationId ? messages.slice(-1) : messages;
  const input = source.map(toUiMessage).filter((message): message is UIMessage => message !== null);
  let result: TurnResult | undefined;
  let bridge: ThinkStreamBridge | undefined;
  if (onStreamEvent) {
    bridge = new ThinkStreamBridge(onStreamEvent);
    await (agent.runTurn as unknown as (options: RunTurnStream) => Promise<void>)({
      mode: "stream",
      input,
      callback: bridge,
    });
  } else {
    result = await (agent.runTurn as unknown as (options: RunTurnWait) => Promise<TurnResult>)({ mode: "wait", input });
  }
  const artifacts = await agent.getTurnArtifacts() as ThinkTurnArtifacts;
  const resultMessage = result?.message ?? (onStreamEvent
    ? (await agent.getMessages() as UIMessage[]).filter((message) => message.role === "assistant").at(-1)
    : undefined);
  const reply = bridge?.error || (resultMessage
    ? await agent.replyFromParts(resultMessage.parts)
    : result?.error || "The agent could not complete this turn.");

  return {
    reply,
    toolCalls: artifacts.toolCalls,
    transaction: artifacts.transactions.at(-1),
    transactions: artifacts.transactions.length > 0 ? artifacts.transactions : undefined,
    chainSwitch: artifacts.chainSwitch,
    suggestions: artifacts.suggestions,
    metadata: artifacts.metadata,
    dexProvider: artifacts.dexProvider,
    modelsUsed: artifacts.modelsUsed,
    finalModel: artifacts.finalModel,
    usage: artifacts.usage,
  };
}
