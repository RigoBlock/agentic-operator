import { describe, it, expect, vi, beforeEach } from "vitest";
import { initTokenResolver, resolveTokenBySymbol, verifyAndRegisterToken, clearTokenResolverCache, getRegisteredTokenSymbol, registerVerifiedTokenAddress, verifyAndRegisterContract } from "../src/services/tokenResolver.js";

const { mockReadContract } = vi.hoisted(() => ({ mockReadContract: vi.fn() }));
vi.mock("../src/services/rpcClient.js", () => ({
  getRpcProvider: vi.fn(() => ({ readContract: mockReadContract })),
}));

function makeMockKv() {
  const store = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
    delete: vi.fn(async (key: string) => { store.delete(key); }),
    list: vi.fn(),
    _store: store,
  };
}

function makeMockFetch(scenarios: Record<string, () => { ok: boolean; status: number; json: unknown } | Response>) {
  return vi.fn(async (url: string) => {
    for (const [prefix, handler] of Object.entries(scenarios)) {
      if (url.includes(prefix)) {
        const res = handler();
        return res instanceof Response ? res : new Response(JSON.stringify(res.json), {
          status: res.status,
          statusText: res.ok ? "OK" : "Error",
        });
      }
    }
    return new Response("{}", { status: 200, statusText: "OK" });
  });
}

describe("resolveTokenBySymbol", () => {
  beforeEach(() => {
    clearTokenResolverCache();
    vi.stubGlobal("fetch", vi.fn());
  });

  it("returns a single CoinGecko match and caches it in KV", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);

    vi.stubGlobal("fetch", makeMockFetch({
      "/search?": () => ({
        ok: true,
        status: 200,
        json: {
          coins: [{ id: "lighter", symbol: "LIT", name: "Lighter", market_cap_rank: 93 }],
        },
      }),
      "/coins/lighter": () => ({
        ok: true,
        status: 200,
        json: { platforms: { ethereum: "0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2" } },
      }),
    }));

    const addr = await resolveTokenBySymbol(1, "LIT");
    expect(addr.toLowerCase()).toBe("0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2");
    expect(kv.put).toHaveBeenCalled();
  });

  it("returns the single KV-cached candidate without calling CoinGecko", async () => {
    const kv = makeMockKv();
    kv._store.set("tokens:1:LIT", JSON.stringify([{
      address: "0x2222222222222222222222222222222222222222",
      name: "Cached LIT",
      symbol: "LIT",
      chainId: 1,
      source: "verified",
    }]));
    initTokenResolver(kv as unknown as KVNamespace);

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const addr = await resolveTokenBySymbol(1, "LIT");
    expect(addr.toLowerCase()).toBe("0x2222222222222222222222222222222222222222");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("throws a disambiguation error when multiple tokens match", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);

    vi.stubGlobal("fetch", makeMockFetch({
      "/search?": () => ({
        ok: true,
        status: 200,
        json: {
          coins: [
            { id: "lighter", symbol: "LIT", name: "Lighter", market_cap_rank: 93 },
            { id: "litentry", symbol: "LIT", name: "Litentry", market_cap_rank: 1560 },
          ],
        },
      }),
      "/coins/lighter": () => ({
        ok: true,
        status: 200,
        json: { platforms: { ethereum: "0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2" } },
      }),
      "/coins/litentry": () => ({
        ok: true,
        status: 200,
        json: { platforms: { ethereum: "0xb59490aB09A0f526Cc7305822aC65f2Ab12f9723" } },
      }),
    }));

    await expect(resolveTokenBySymbol(1, "LIT")).rejects.toThrow(/Multiple tokens match/);
  });

  it("falls back to asking for an address when CoinGecko is slow", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);

    vi.stubGlobal("fetch", vi.fn(() => new Promise((_, reject) => {
      setTimeout(() => reject(new Error("Timeout")), 50);
    })));

    await expect(resolveTokenBySymbol(1, "SLOW")).rejects.toThrow(/temporarily unavailable/);
  });
});

describe("verifyAndRegisterToken", () => {
  beforeEach(() => {
    clearTokenResolverCache();
    vi.stubGlobal("fetch", vi.fn());
  });

  it("resolves a symbol from a verified KV registration after the memory cache is cleared", async () => {
    const kv = makeMockKv();
    kv.list = vi.fn(async () => ({
      keys: [{ name: "tokens:8453:GRG" }],
      list_complete: true,
      cursor: "",
    }));
    initTokenResolver(kv as unknown as KVNamespace);
    await registerVerifiedTokenAddress(8453, "GRG", "0x09188484e1ab980daef53a9755241d759c5b7d60", "Rigo Token");
    clearTokenResolverCache();

    await expect(getRegisteredTokenSymbol(8453, "0x09188484e1ab980daef53a9755241d759c5b7d60"))
      .resolves.toBe("GRG");
    await expect(getRegisteredTokenSymbol(8453, "0x0000000000000000000000000000000000000001"))
      .resolves.toBeUndefined();
  });

  it("verifies a name with CoinGecko and stores the mapping", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);

    vi.stubGlobal("fetch", makeMockFetch({
      "/search?": () => ({
        ok: true,
        status: 200,
        json: {
          coins: [
            { id: "lighter", symbol: "LIT", name: "Lighter", market_cap_rank: 93 },
            { id: "litentry", symbol: "LIT", name: "Litentry", market_cap_rank: 1560 },
          ],
        },
      }),
      "/coins/lighter": () => ({
        ok: true,
        status: 200,
        json: { platforms: { ethereum: "0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2" } },
      }),
    }));

    const stored = await verifyAndRegisterToken(1, "LIT", "Lighter");
    expect(stored.toLowerCase()).toBe("0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2");
  });

});


describe("CoinGecko API resilience", () => {
  beforeEach(() => {
    clearTokenResolverCache();
  });

  it("does not retry on CoinGecko 429 and asks for address/name", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);

    const fetchMock = vi.fn(async () => new Response("rate limit", { status: 429, statusText: "Too Many Requests" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(resolveTokenBySymbol(1, "LIT")).rejects.toThrow(/rate-limited/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a transient 403 once and reports access denial rather than a rate limit", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);

    const fetchMock = vi.fn(async () => new Response("forbidden", { status: 403, statusText: "Forbidden" }));
    vi.stubGlobal("fetch", fetchMock);

    const error = await resolveTokenBySymbol(1, "LIT").catch((err) => err);
    expect(error.message).toContain("denied the request");
    expect(error.message).not.toContain("rate-limited");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sends no auth headers when no API key is configured", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const url = _url as string;
      expect(init?.headers).toBeUndefined();
      if (url.includes("/search?")) {
        return new Response(JSON.stringify({
          coins: [{ id: "lighter", symbol: "LIT", name: "Lighter", market_cap_rank: 93 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ platforms: { ethereum: "0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2" } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const addr = await resolveTokenBySymbol(1, "LIT");
    expect(addr.toLowerCase()).toBe("0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sends the x-cg-demo-api-key header when COINGECKO_API_KEY is configured", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace, "demo-key-123");

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const url = _url as string;
      if (url.includes("/search?")) {
        expect(init?.headers).toMatchObject({ "x-cg-demo-api-key": "demo-key-123" });
        return new Response(JSON.stringify({
          coins: [{ id: "lighter", symbol: "LIT", name: "Lighter", market_cap_rank: 93 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ platforms: { ethereum: "0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2" } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const addr = await resolveTokenBySymbol(1, "LIT");
    expect(addr.toLowerCase()).toBe("0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("dedupes concurrent lookups for the same chain+symbol", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);

    let callCount = 0;
    const fetchMock = vi.fn(async (url: string) => {
      callCount++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (url.includes("/search?")) {
        return new Response(JSON.stringify({
          coins: [{ id: "lighter", symbol: "LIT", name: "Lighter", market_cap_rank: 93 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        platforms: { ethereum: "0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2" },
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const [addr1, addr2] = await Promise.all([
      resolveTokenBySymbol(1, "LIT"),
      resolveTokenBySymbol(1, "LIT"),
    ]);

    expect(addr1).toBe(addr2);
    expect(callCount).toBe(2); // one shared search + one shared detail
  });
});


describe("verifyAndRegisterContract", () => {
  beforeEach(() => {
    clearTokenResolverCache();
    mockReadContract.mockReset();
  });

  it("verifies any ERC-20 address once and reuses its registered symbol", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);
    const address = "0xBC0BEA8E634ec838a2a45F8A43E7E16Cd2a8BA99";
    mockReadContract.mockImplementation(({ functionName }) =>
      Promise.resolve(functionName === "name" ? "Rigo Token" : "GRG"));

    await expect(verifyAndRegisterContract(137, address, "GRG")).resolves.toBe("GRG");
    expect(mockReadContract).toHaveBeenCalledOnce();
    expect(mockReadContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "symbol" }));
    expect(kv.put).toHaveBeenCalledWith(
      "tokens:137:GRG",
      expect.stringContaining(address),
      { expirationTtl: 30 * 24 * 60 * 60 },
    );

    mockReadContract.mockClear();
    await expect(verifyAndRegisterContract(137, address, "GRG")).resolves.toBe("GRG");
    expect(mockReadContract).not.toHaveBeenCalled();
  });

  it("rejects a symbol mismatch without storing the mapping", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);
    const address = "0xBC0BEA8E634ec838a2a45F8A43E7E16Cd2a8BA99";
    mockReadContract.mockImplementation(({ functionName }) =>
      Promise.resolve(functionName === "name" ? "Other Token" : "OTHER"));

    await expect(verifyAndRegisterContract(137, address, "GRG")).rejects.toThrow("symbol OTHER, not GRG");
    expect(kv.put).not.toHaveBeenCalled();
  });
});


describe("same-symbol token registrations", () => {
  beforeEach(() => {
    clearTokenResolverCache();
    mockReadContract.mockReset();
  });

  it("preserves distinct addresses and requires disambiguation instead of overwriting", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);
    const first = "0xBC0BEA8E634ec838a2a45F8A43E7E16Cd2a8BA99";
    const second = "0x09188484e1ab980daef53a9755241d759c5b7d60";
    await registerVerifiedTokenAddress(137, "GRG", first, "First GRG");
    await registerVerifiedTokenAddress(137, "GRG", second, "Second GRG");

    const candidates = JSON.parse(kv._store.get("tokens:137:GRG")!);
    expect(candidates).toHaveLength(2);
    expect(candidates.map((candidate: { address: string }) => candidate.address)).toEqual([first, second]);
    await expect(resolveTokenBySymbol(137, "GRG")).rejects.toThrow(/Multiple tokens match "GRG"/);
    await expect(getRegisteredTokenSymbol(137, first)).resolves.toBe("GRG");
    await expect(getRegisteredTokenSymbol(137, second)).resolves.toBe("GRG");
  });

  it("deduplicates concurrent symbol verification RPC calls", async () => {
    const kv = makeMockKv();
    initTokenResolver(kv as unknown as KVNamespace);
    const address = "0xBC0BEA8E634ec838a2a45F8A43E7E16Cd2a8BA99";
    mockReadContract.mockImplementation(() => Promise.resolve("GRG"));

    await Promise.all([
      verifyAndRegisterContract(137, address, "GRG"),
      verifyAndRegisterContract(137, address, "GRG"),
    ]);

    expect(mockReadContract).toHaveBeenCalledOnce();
  });
});
