import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PUBLIC_ORIGIN, getPublicOrigin } from "../src/services/publicOrigin.js";

const originalOrigin = process.env.PUBLIC_ORIGIN;

afterEach(() => {
  if (originalOrigin === undefined) delete process.env.PUBLIC_ORIGIN;
  else process.env.PUBLIC_ORIGIN = originalOrigin;
});

describe("environment-specific public origin", () => {
  it("uses the explicit environment origin for each deployment", () => {
    expect(getPublicOrigin({ PUBLIC_ORIGIN: "https://trader.staging.rigoblock.com" }))
      .toBe("https://trader.staging.rigoblock.com");
    expect(getPublicOrigin({ PUBLIC_ORIGIN: "https://trader.rigoblock.com" }))
      .toBe("https://trader.rigoblock.com");
  });

  it("uses the production origin only as an unset fallback", () => {
    delete process.env.PUBLIC_ORIGIN;
    expect(getPublicOrigin({})).toBe(DEFAULT_PUBLIC_ORIGIN);
  });
});
