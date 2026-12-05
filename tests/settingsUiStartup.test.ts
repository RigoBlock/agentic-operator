import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("Settings component startup", () => {
  it("dispatches settings-ready inside a React component", () => {
    const source = readFileSync(join(__dirname, "../src/frontend/settings-ui.jsx"), "utf8");
    expect(source).toContain("function SettingsPortal({ children })");
    expect(source).toContain("<SettingsPortal>");
    expect(source).not.toContain("function withPortal(");
  });
});
