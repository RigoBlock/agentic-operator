import { describe, expect, it, vi } from "vitest";

function element() {
  return new Proxy({
    addEventListener: vi.fn(),
    style: {},
    classList: { add: vi.fn(), remove: vi.fn(), toggle: vi.fn(), contains: vi.fn() },
    value: "",
    checked: false,
  }, {
    get: (target, property) => property in target
      ? target[property as keyof typeof target]
      : vi.fn(),
  });
}

vi.stubGlobal("document", { getElementById: () => element(), addEventListener: vi.fn() });
vi.stubGlobal("window", { addEventListener: vi.fn(), dispatchEvent: vi.fn() });
vi.stubGlobal("localStorage", {
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
  removeItem: vi.fn(),
});

// @ts-expect-error plain-JS frontend module without type declarations
const { renderRichContent } = await import("../public/frontend/chat-ui.js");

describe("assistant rich-content rendering", () => {
  it("escapes markdown-link URLs before restoring anchors", () => {
    const rendered = renderRichContent('[x](https://a/"><img src=x onerror="window.__xss=1">)');

    expect(rendered).not.toContain("<img");
    expect(rendered).not.toContain('onerror="');
    expect(rendered).toContain("https://a/&quot;&gt;&lt;img");
    expect(rendered).toContain("target=\"_blank\"");
  });

  it("preserves normal HTTPS markdown links", () => {
    const rendered = renderRichContent("[Explorer](https://example.com/tx/0xabc?a=1&b=2)");

    expect(rendered).toContain('<a href="https://example.com/tx/0xabc?a=1&amp;b=2" target="_blank" rel="noopener">Explorer</a>');
  });
});
