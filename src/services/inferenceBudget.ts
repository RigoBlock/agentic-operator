import type { Env } from "../types.js";

const WINDOW_MS = 24 * 60 * 60 * 1000;
export const CHAT_UPTO_MICRO_USDC = 20_000n;
export const DEFAULT_INFERENCE_DAILY_LIMIT_USD = 10;

interface BudgetRecord {
  windowStart: number;
  spentMicro: string;
  reservedMicro: string;
}

type BudgetRequest =
  | { action: "reserve"; limitMicro: string; amountMicro: string }
  | { action: "settle"; actualMicro: string; reservedMicro: string }
  | { action: "release"; reservedMicro: string }
  | { action: "status" };

export class InferenceBudget implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  private async current(): Promise<BudgetRecord> {
    const now = Date.now();
    const empty = { windowStart: now, spentMicro: "0", reservedMicro: "0" };
    const record = await this.state.storage.get<BudgetRecord>("record") || empty;
    return now - record.windowStart >= WINDOW_MS ? empty : record;
  }

  async fetch(request: Request): Promise<Response> {
    const input = await request.json<BudgetRequest>();
    return Response.json(await this.state.blockConcurrencyWhile(async () => {
      const record = await this.current();
      let spent = BigInt(record.spentMicro);
      let reserved = BigInt(record.reservedMicro);

      if (input.action === "reserve") {
        const limit = BigInt(input.limitMicro);
        const amount = BigInt(input.amountMicro);
        if (limit > 0n && spent + reserved + amount > limit) return { allowed: false };
        reserved += amount;
      } else if (input.action === "settle") {
        const actual = BigInt(input.actualMicro);
        const reservation = BigInt(input.reservedMicro);
        reserved = reserved > reservation ? reserved - reservation : 0n;
        spent += actual;
      } else if (input.action === "release") {
        const reservation = BigInt(input.reservedMicro);
        reserved = reserved > reservation ? reserved - reservation : 0n;
      }

      await this.state.storage.put("record", {
        windowStart: record.windowStart,
        spentMicro: spent.toString(),
        reservedMicro: reserved.toString(),
      } satisfies BudgetRecord);
      return {
        allowed: true,
        spentMicro: spent.toString(),
        reservedMicro: reserved.toString(),
        windowStart: record.windowStart,
      };
    }));
  }
}

function stub(env: Env, operatorAddress: string): DurableObjectStub {
  if (!env.INFERENCE_BUDGET) {
    throw new Error("INFERENCE_BUDGET Durable Object binding is required for inference budgets");
  }
  return env.INFERENCE_BUDGET.get(env.INFERENCE_BUDGET.idFromName(operatorAddress.toLowerCase()));
}

async function call(
  env: Env,
  operatorAddress: string,
  input: BudgetRequest,
): Promise<{ allowed: boolean; spentMicro: string; reservedMicro: string; windowStart: number }> {
  const response = await stub(env, operatorAddress).fetch(new Request("https://inference-budget/", {
    method: "POST",
    body: JSON.stringify(input),
  }));
  return response.json();
}

export function reserveInferenceBudget(
  env: Env,
  operatorAddress: string,
  limitMicro: bigint,
): Promise<{ allowed: boolean }> {
  return call(env, operatorAddress, {
    action: "reserve",
    limitMicro: limitMicro.toString(),
    amountMicro: CHAT_UPTO_MICRO_USDC.toString(),
  });
}

export function settleInferenceBudget(
  env: Env,
  operatorAddress: string,
  actualMicro: bigint,
): Promise<unknown> {
  return call(env, operatorAddress, {
    action: "settle",
    actualMicro: actualMicro.toString(),
    reservedMicro: CHAT_UPTO_MICRO_USDC.toString(),
  });
}

export function releaseInferenceBudget(
  env: Env,
  operatorAddress: string,
): Promise<unknown> {
  return call(env, operatorAddress, {
    action: "release",
    reservedMicro: CHAT_UPTO_MICRO_USDC.toString(),
  });
}
