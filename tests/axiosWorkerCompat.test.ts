import { afterEach, describe, expect, it, vi } from "vitest";
import axios from "axios";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Axios Cloudflare Workers compatibility", () => {
  it("omits the default cache mode when the Workers Request constructor rejects it", async () => {
    const NativeRequest = globalThis.Request;
    class WorkersRequest extends NativeRequest {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        if (String(init?.cache) === "default") throw new TypeError("Unsupported cache mode: default");
        super(input, init);
      }
    }
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("Request", WorkersRequest);
    vi.stubGlobal("fetch", fetchMock);

    const response = await axios.get("https://example.com/resource", { adapter: "fetch" });

    expect(response.data).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
