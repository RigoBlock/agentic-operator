import { describe, expect, it, vi } from "vitest";
import { DEFAULT_INFERENCE_DAILY_LIMIT_USD, InferenceBudget } from "../src/services/inferenceBudget.js";

function budget() {
  const records = new Map<string, unknown>();
  const state = {
    storage: {
      get: async (key: string) => records.get(key),
      put: async (key: string, value: unknown) => { records.set(key, value); },
    },
    blockConcurrencyWhile: <T>(callback: () => Promise<T>) => callback(),
  };
  return new InferenceBudget(state as any);
}

function call(instance: InferenceBudget, input: Record<string, unknown>): Promise<{
  allowed: boolean;
  spentMicro: string;
  reservedMicro: string;
  windowStart: number;
}> {
  return instance.fetch(new Request("https://budget/", {
    method: "POST",
    body: JSON.stringify(input),
  })).then((response) => response.json());
}

describe("rolling inference budget", () => {
  it("defaults operators to 10 USDC per rolling 24 hours", () => {
    expect(DEFAULT_INFERENCE_DAILY_LIMIT_USD).toBe(10);
  });

  it("reserves, settles, and releases atomically within a 24-hour window", async () => {
    const instance = budget();
    const limitMicro = "30000";
    const first = await call(instance, { action: "reserve", limitMicro, amountMicro: "20000" });
    expect(first.allowed).toBe(true);
    expect(first.reservedMicro).toBe("20000");

    const second = await call(instance, { action: "reserve", limitMicro, amountMicro: "20000" });
    expect(second.allowed).toBe(false);

    const settled = await call(instance, { action: "settle", actualMicro: "5000", reservedMicro: "20000" });
    expect(settled.spentMicro).toBe("5000");
    expect(settled.reservedMicro).toBe("0");

    const reservedAgain = await call(instance, { action: "reserve", limitMicro, amountMicro: "20000" });
    expect(reservedAgain.allowed).toBe(true);
    const released = await call(instance, { action: "release", reservedMicro: "20000" });
    expect(released.reservedMicro).toBe("0");
    expect(released.spentMicro).toBe("5000");
  });

  it("resets spent and reserved amounts after 24 hours", async () => {
    vi.useFakeTimers();
    try {
      const instance = budget();
      await call(instance, { action: "reserve", limitMicro: "30000", amountMicro: "20000" });
      await call(instance, { action: "settle", actualMicro: "5000", reservedMicro: "20000" });
      await call(instance, { action: "reserve", limitMicro: "10000", amountMicro: "10000" });
      vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);
      const status = await call(instance, { action: "reserve", limitMicro: "10000", amountMicro: "10000" });
      expect(status.allowed).toBe(true);
      expect(status.spentMicro).toBe("0");
      expect(status.reservedMicro).toBe("10000");
    } finally {
      vi.useRealTimers();
    }
  });
});
