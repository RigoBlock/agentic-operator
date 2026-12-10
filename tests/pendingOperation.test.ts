import { describe, expect, it, vi } from "vitest";
import { createMockPendingOperationNamespace } from "./pendingOperationMock.js";
import {
  consumePendingSimulation,
  storePendingSimulation,
} from "../src/services/execution.js";
import { cancelPendingOperation } from "../src/services/pendingOperation.js";
import type { Env, UnsignedTransaction } from "../src/types.js";

const OPERATOR = "0x1111111111111111111111111111111111111111";
const VAULT = "0x2222222222222222222222222222222222222222";

function transaction(): UnsignedTransaction {
  return {
    from: OPERATOR,
    to: VAULT,
    data: "0xac9650d8",
    value: "0x0",
    chainId: 8453,
    gas: "0x5208",
    maxFeePerGas: "0x1",
    maxPriorityFeePerGas: "0x1",
    description: "Stored swap",
    navShieldChecked: true,
  };
}

function durableEnv(): Env {
  return {
    KV: {} as KVNamespace,
    PENDING_OPERATIONS: createMockPendingOperationNamespace().namespace as any,
  } as Env;
}

describe("atomic stored-operation lifecycle", () => {
  it("uses idFromName for UUID operation IDs instead of the 64-hex-only idFromString", async () => {
    const pending = createMockPendingOperationNamespace();
    let idFromNameCalls = 0;
    pending.namespace.idFromName = (id: string) => {
      idFromNameCalls++;
      return id;
    };
    (pending.namespace as any).idFromString = () => {
      throw new Error("Invalid Durable Object ID. Durable Object IDs must be 64 hex digits.");
    };
    const env = { KV: {} as KVNamespace, PENDING_OPERATIONS: pending.namespace as any } as Env;

    const operationId = await storePendingSimulation(env, VAULT, "reply", [transaction()], OPERATOR);

    expect(operationId).toContain("-");
    expect(idFromNameCalls).toBe(1);
    expect(await consumePendingSimulation(env, operationId)).not.toBeNull();
  });

  it("allows exactly one of two concurrent confirmations to consume an operation", async () => {
    const env = durableEnv();
    const operationId = await storePendingSimulation(env, VAULT, "reply", [transaction()], OPERATOR);

    const results = await Promise.all([
      consumePendingSimulation(env, operationId),
      consumePendingSimulation(env, operationId),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter(result => result === null)).toHaveLength(1);
    expect(await consumePendingSimulation(env, operationId)).toBeNull();
  });

  it("deletes the operation record immediately after consumption", async () => {
    const pending = createMockPendingOperationNamespace();
    const env = { KV: {} as KVNamespace, PENDING_OPERATIONS: pending.namespace as any } as Env;
    const operationId = await storePendingSimulation(env, VAULT, "reply", [transaction()], OPERATOR);

    expect(pending.records.has(operationId)).toBe(true);
    expect(await consumePendingSimulation(env, operationId)).not.toBeNull();
    expect(pending.records.has(operationId)).toBe(false);
  });

  it("deletes a cancelled operation so it can no longer be consumed", async () => {
    const pending = createMockPendingOperationNamespace();
    const env = { KV: {} as KVNamespace, PENDING_OPERATIONS: pending.namespace as any } as Env;
    const operationId = await storePendingSimulation(env, VAULT, "reply", [transaction()], OPERATOR);

    await cancelPendingOperation(env, operationId);

    expect(pending.records.has(operationId)).toBe(false);
    expect(await consumePendingSimulation(env, operationId)).toBeNull();
  });

  it("keeps two prepared operation IDs independent", async () => {
    const env = durableEnv();
    const first = await storePendingSimulation(env, VAULT, "first", [transaction()], OPERATOR);
    const second = await storePendingSimulation(env, VAULT, "second", [transaction()], OPERATOR);

    expect(first).not.toBe(second);
    const firstConsumed = await consumePendingSimulation(env, first);
    expect(firstConsumed?.reply).toBe("first");
    expect(await consumePendingSimulation(env, first)).toBeNull();

    const secondConsumed = await consumePendingSimulation(env, second);
    expect(secondConsumed?.reply).toBe("second");
    expect(await consumePendingSimulation(env, second)).toBeNull();
  });

  it("rejects operations after their 5-minute lifetime", async () => {
    vi.useFakeTimers();
    try {
      const env = durableEnv();
      const operationId = await storePendingSimulation(env, VAULT, "reply", [transaction()], OPERATOR);
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);

      expect(await consumePendingSimulation(env, operationId)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
