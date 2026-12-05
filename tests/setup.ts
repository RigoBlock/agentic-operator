/**
 * Vitest setup — injects a dummy Alchemy API key so unit tests that exercise
 * on-chain helpers via `getRpcUrl()` / `getRpcProvider()` do not throw at
 * import/call time. Integration tests that need a live key should set it in the
 * environment (or `.dev.vars`) before running; that real value takes precedence.
 */
import { vi } from "vitest";

vi.mock("cloudflare:workers", async () => {
  return await import("./cloudflareWorkersMock.js");
}, { virtual: true });

vi.mock("cloudflare:email", async () => {
  return await import("./cloudflareEmailMock.js");
}, { virtual: true });

if (!process.env.ALCHEMY_API_KEY) {
  process.env.ALCHEMY_API_KEY = "test-key";
}
