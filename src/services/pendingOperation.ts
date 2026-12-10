import type { Address, Hex } from "viem";
import type { Env, TransactionDraft } from "../types.js";

export interface StoredTransaction {
  from: Address;
  to: Address;
  data: Hex;
  value: string;
  chainId: number;
  gas: string;
  maxFeePerGas: Hex;
  maxPriorityFeePerGas: Hex;
  description: string;
  swapMeta?: TransactionDraft["swapMeta"];
  metrics?: Record<string, unknown>;
}

export interface PendingSimulation {
  operationId: string;
  vaultAddress: string;
  operatorAddress?: string;
  reply: string;
  txs: StoredTransaction[];
  createdAt: number;
}

type PendingOperationRequest =
  | { action: "store"; record: PendingSimulation }
  | { action: "consume" }
  | { action: "cancel" };

export const PENDING_OPERATION_TTL_MS = 5 * 60 * 1000;

export class PendingOperation implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const input = await request.json<PendingOperationRequest>();
    if (input.action === "store") {
      await this.state.blockConcurrencyWhile(async () => {
        await this.state.storage.put("record", input.record);
        await this.state.storage.setAlarm(Date.now() + PENDING_OPERATION_TTL_MS);
      });
      return Response.json({ operationId: input.record.operationId });
    }

    if (input.action === "cancel") {
      await this.state.blockConcurrencyWhile(() => this.state.storage.delete("record"));
      return Response.json({ ok: true });
    }

    const record = await this.state.blockConcurrencyWhile(async () => {
      const current = await this.state.storage.get<PendingSimulation>("record");
      if (!current || Date.now() - current.createdAt >= PENDING_OPERATION_TTL_MS) return null;
      await this.state.storage.delete("record");
      return current;
    });
    return Response.json(record);
  }

  async alarm(): Promise<void> {
    await this.state.storage.delete("record");
  }
}

function stub(env: Env, operationId: string): DurableObjectStub {
  if (!env.PENDING_OPERATIONS) {
    throw new Error("PENDING_OPERATIONS Durable Object binding is required for stored operations");
  }
  const namespace = env.PENDING_OPERATIONS;
  return namespace.get(namespace.idFromName(operationId));
}

export async function storePendingOperation(
  env: Env,
  record: PendingSimulation,
): Promise<void> {
  await stub(env, record.operationId).fetch(new Request("https://pending-operation/store", {
    method: "POST",
    body: JSON.stringify({ action: "store", record } satisfies PendingOperationRequest),
  }));
}

export async function consumePendingOperation(
  env: Env,
  operationId: string,
): Promise<PendingSimulation | null> {
  const response = await stub(env, operationId).fetch(new Request("https://pending-operation/consume", {
    method: "POST",
    body: JSON.stringify({ action: "consume" } satisfies PendingOperationRequest),
  }));
  return response.json<PendingSimulation | null>();
}

export async function cancelPendingOperation(
  env: Env,
  operationId: string,
): Promise<void> {
  await stub(env, operationId).fetch(new Request("https://pending-operation/cancel", {
    method: "POST",
    body: JSON.stringify({ action: "cancel" } satisfies PendingOperationRequest),
  }));
}
