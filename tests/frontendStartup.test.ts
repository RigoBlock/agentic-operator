// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../public/frontend/think-chat.js", () => ({}));
vi.mock("../public/frontend/settings-ui.js", () => ({}));

describe("frontend startup", () => {
  it("registers a working send handler before the Think bridge mounts", async () => {
    (globalThis as any).document.documentElement.innerHTML = readFileSync(join(__dirname, "../public/index.html"), "utf8");
    // @ts-expect-error The browser entry point is plain JavaScript.
    await import("../public/frontend/main.js");
    expect(typeof (globalThis as any).sendMessage).toBe("function");
    const listener = vi.fn();
    (globalThis as any).addEventListener("rigoblock:send", listener);
    expect(() => (globalThis as any).sendMessage()).not.toThrow();
    expect(listener).toHaveBeenCalledOnce();
  });
});
