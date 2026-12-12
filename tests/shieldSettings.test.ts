import { describe, expect, it } from "vitest";
import { ShieldSettings } from "../src/services/shieldSettings.js";
import type { Env } from "../src/types.js";

function createAgent() {
  const values = new Map<string, unknown>();
  const ctx = {
    storage: {
      kv: {
        get: async (key: string) => values.get(key),
        put: async (key: string, value: unknown) => { values.set(key, value); },
        delete: async (key: string) => { values.delete(key); },
      },
    },
  };
  return { agent: new ShieldSettings(ctx as never, {} as Env), values };
}

describe("ShieldSettings", () => {
  it("stores operator overrides with a 10-minute expiry", async () => {
    const { agent } = createAgent();
    await agent.setNavThreshold(20);
    await agent.setSwapTolerance(10);
    expect(await agent.getNavThreshold()).toBe(20);
    expect(await agent.getSwapTolerance()).toBe(10);
    await agent.clearNavThreshold();
    await agent.clearSwapTolerance();
    expect(await agent.getNavThreshold()).toBeNull();
    expect(await agent.getSwapTolerance()).toBeNull();
  });

  it("ignores and deletes expired overrides", async () => {
    const { agent, values } = createAgent();
    values.set("nav", { value: 20, expiresAt: Date.now() - 1 });
    values.set("swap", { value: 10, expiresAt: Date.now() - 1 });
    expect(await agent.getNavThreshold()).toBeNull();
    expect(await agent.getSwapTolerance()).toBeNull();
    expect(values.has("nav")).toBe(false);
    expect(values.has("swap")).toBe(false);
  });
});
