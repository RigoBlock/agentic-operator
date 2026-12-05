import type { Env } from "../types.js";
import { getEnv } from "./envContext.js";

export const DEFAULT_PUBLIC_ORIGIN = "https://trader.rigoblock.com";

export function getPublicOrigin(env?: Pick<Env, "PUBLIC_ORIGIN">): string {
  const origin = env?.PUBLIC_ORIGIN ?? getEnv()?.PUBLIC_ORIGIN ?? process.env.PUBLIC_ORIGIN ?? DEFAULT_PUBLIC_ORIGIN;
  return origin.replace(/\/+$/, "");
}

export function publicUrl(path: string, origin?: string): string {
  const base = origin ?? getPublicOrigin();
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}
