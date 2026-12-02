import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sha256, type Hex } from "viem";
import {
  buildAuthMessage,
  verifyOperatorRequestAuth,
  verifySessionToken,
  computeNetworkHash,
  AuthError,
} from "../src/services/auth.js";
import { createOperatorAuthMiddleware } from "../src/middleware/operatorAuth.js";
import type { AppVariables, Env } from "../src/types.js";

function createMockKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string, type?: string) => {
      const value = store.get(key);
      if (!value) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    put: async (key: string, value: string) => { store.set(key, value); },
    delete: async (key: string) => { store.delete(key); },
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

async function credential() {
  const account = privateKeyToAccount(generatePrivateKey());
  const timestamp = Date.now();
  const signature = await account.signMessage({ message: buildAuthMessage(account.address, timestamp) });
  return { operatorAddress: account.address, authSignature: signature, authTimestamp: timestamp };
}

function createApp(kv: KVNamespace, withMiddleware = false) {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  if (withMiddleware) app.use("*", createOperatorAuthMiddleware());
  app.post("/privileged", async (c) => {
    const body = await c.req.json<any>();
    try {
      await verifyOperatorRequestAuth(c, body);
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof AuthError) return c.json({ error: err.message }, err.status as 401 | 403);
      throw err;
    }
  });
  return app;
}

const deviceHeaders = {
  "content-type": "application/json",
  "x-device-id": "0x" + "ab".repeat(32),
  "user-agent": "request-auth-test/1.0",
};

describe("request-level operator signature redemption", () => {
  it("mints a session for a raw body signature and rejects its replay", async () => {
    const kv = createMockKV();
    const app = createApp(kv);
    const auth = await credential();

    const first = await app.request("/privileged", {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify(auth),
    }, { KV: kv } as Env);

    expect(first.status).toBe(200);
    expect(first.headers.get("X-Session-Token")).toBeTruthy();
    expect(first.headers.get("Set-Cookie")).toContain("HttpOnly");

    const second = await app.request("/privileged", {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify(auth),
    }, { KV: kv } as Env);
    expect(second.status).toBe(401);
    expect(await second.text()).toContain("Signature already used");
  });

  it("does not double-consume header redemption and accepts the bound session", async () => {
    const kv = createMockKV();
    const app = createApp(kv, true);
    const auth = await credential();
    const headers = {
      ...deviceHeaders,
      "x-operator-address": auth.operatorAddress,
      "x-auth-signature": auth.authSignature,
      "x-auth-timestamp": String(auth.authTimestamp),
    };

    const first = await app.request("/privileged", {
      method: "POST",
      headers,
      body: JSON.stringify(auth),
    }, { KV: kv } as Env);
    expect(first.status).toBe(200);
    const session = first.headers.get("X-Session-Token")!;

    const second = await app.request("/privileged", {
      method: "POST",
      headers: { ...deviceHeaders, "x-session-token": session },
      body: JSON.stringify({ operatorAddress: auth.operatorAddress }),
    }, { KV: kv } as Env);
    expect(second.status).toBe(200);

    const replay = await app.request("/privileged", {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify(auth),
    }, { KV: kv } as Env);
    expect(replay.status).toBe(401);
  });

  it("rejects sessions issued before the v3 security upgrade", async () => {
    const kv = createMockKV();
    const token = "0x" + "cd".repeat(32) as Hex;
    const networkHash = computeNetworkHash(deviceHeaders["x-device-id"], deviceHeaders["user-agent"]);
    await kv.put(`sess:${sha256(token)}`, JSON.stringify({
      address: "0x1111111111111111111111111111111111111111",
      networkHash,
      createdAt: Date.now(),
    }));

    expect(await verifySessionToken(kv, token, networkHash)).toBeNull();
  });
});
