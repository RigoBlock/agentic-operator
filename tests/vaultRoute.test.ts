import { beforeEach, describe, expect, it, vi } from "vitest";

const getVaultInfo = vi.hoisted(() => vi.fn());
vi.mock("../src/services/vault.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/services/vault.js")>(),
  getVaultInfo,
}));

import { app } from "../src/index.js";

const VAULT = "0xEfa4bDf566aE50537A507863612638680420645C";
const env = {
  KV: {} as KVNamespace,
  ALCHEMY_API_KEY: "test",
  UNISWAP_API_KEY: "test",
  ZEROX_API_KEY: "test",
  CDP_API_KEY_ID: "",
  CDP_API_KEY_SECRET: "",
} as any;

describe("vault lookup failures", () => {
  beforeEach(() => {
    getVaultInfo.mockReset();
  });

  it("returns vault data for a valid pool", async () => {
    getVaultInfo.mockResolvedValue({
      address: VAULT,
      name: "alcyoneus",
      symbol: "ALC",
      owner: "0xcA9F5049c1Ea8FC78574f94B7Cf5bE5fEE354C31",
      totalSupply: "1",
      decimals: 18,
    });
    const response = await app.request(`/api/vault?address=${VAULT}&chain=1`, {}, env);
    expect(response.status).toBe(200);
    expect((await response.json() as any).name).toBe("alcyoneus");
  });

  it("does not misreport missing RPC configuration as an invalid vault", async () => {
    getVaultInfo.mockRejectedValue(new Error("ALCHEMY_API_KEY is not configured"));
    const response = await app.fetch(new Request(`https://test.local/api/vault?address=${VAULT}&chain=1`), env);
    expect(response.status).toBe(503);
    expect((await response.json() as any).error).toBe("Vault lookup unavailable");
  });
});
