import { DurableObject } from "cloudflare:workers";
import { callable } from "agents";
import type { Env } from "../types.js";

interface OverrideValue {
  value: number;
  expiresAt: number;
}

const OVERRIDE_TTL_MS = 600_000;

export class ShieldSettings extends DurableObject<Env> {
  private async setOverride(kind: "nav" | "swap", value: number): Promise<void> {
    if (!Number.isFinite(value)) throw new Error("Shield override must be a finite number");
    if (kind === "nav" && (value < 1 || value > 100)) throw new Error("NAV shield threshold must be between 1% and 100%");
    if (kind === "swap" && (value < 0.5 || value > 50)) throw new Error("Swap Shield tolerance must be between 0.5% and 50%");
    await this.ctx.storage.kv.put(kind, { value, expiresAt: Date.now() + OVERRIDE_TTL_MS } satisfies OverrideValue);
  }

  private async getOverride(kind: "nav" | "swap"): Promise<number | null> {
    const override = await this.ctx.storage.kv.get<OverrideValue>(kind);
    if (!override) return null;
    if (override.expiresAt <= Date.now()) {
      await this.ctx.storage.kv.delete(kind);
      return null;
    }
    return override.value;
  }

  @callable()
  async setNavThreshold(value: number): Promise<void> {
    await this.setOverride("nav", value);
  }

  @callable()
  async getNavThreshold(): Promise<number | null> {
    return this.getOverride("nav");
  }

  @callable()
  async clearNavThreshold(): Promise<void> {
    await this.ctx.storage.kv.delete("nav");
  }

  @callable()
  async setSwapTolerance(value: number): Promise<void> {
    await this.setOverride("swap", value);
  }

  @callable()
  async getSwapTolerance(): Promise<number | null> {
    return this.getOverride("swap");
  }

  @callable()
  async clearSwapTolerance(): Promise<void> {
    await this.ctx.storage.kv.delete("swap");
  }
}

function stub(env: Env, operatorAddress: string): DurableObjectStub<ShieldSettings> {
  if (!env.SHIELD_SETTINGS) throw new Error("SHIELD_SETTINGS binding is required for shield overrides");
  return env.SHIELD_SETTINGS.get(env.SHIELD_SETTINGS.idFromName(operatorAddress.toLowerCase()));
}

export async function setNavShieldOverride(env: Env, operatorAddress: string, pct: bigint): Promise<void> {
  await stub(env, operatorAddress).setNavThreshold(Number(pct));
}

export async function getNavShieldOverride(env: Env, operatorAddress: string): Promise<bigint | null> {
  const value = await stub(env, operatorAddress).getNavThreshold();
  return value === null ? null : BigInt(value);
}

export async function clearNavShieldOverride(env: Env, operatorAddress: string): Promise<void> {
  await stub(env, operatorAddress).clearNavThreshold();
}

export async function setSwapShieldOverride(env: Env, operatorAddress: string, pct: number): Promise<void> {
  await stub(env, operatorAddress).setSwapTolerance(pct);
}

export async function getSwapShieldOverride(env: Env, operatorAddress: string): Promise<number | null> {
  return stub(env, operatorAddress).getSwapTolerance();
}

export async function clearSwapShieldOverride(env: Env, operatorAddress: string): Promise<void> {
  await stub(env, operatorAddress).clearSwapTolerance();
}
