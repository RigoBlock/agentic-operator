import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const source = readFileSync(join(__dirname, "../public/frontend/telegram.js"), "utf8");

describe("Telegram pairing frontend authentication", () => {
  it("requests authentication before generating a pairing code when no session exists", () => {
    const authGate = source.indexOf("if (!getSessionToken() && !authSignature)");
    const signCall = source.indexOf("window.signAuthMessage()", authGate);
    const pairCall = source.indexOf("fetch('/api/telegram/pair'", authGate);

    expect(authGate).toBeGreaterThan(-1);
    expect(signCall).toBeGreaterThan(authGate);
    expect(pairCall).toBeGreaterThan(signCall);
  });

  it("captures the session returned by the pairing request", () => {
    expect(source).toContain("captureSessionToken(res)");
  });

  it("refreshes the linked badge after a successful reset", () => {
    const resetCall = source.indexOf("fetch('/api/delegation/telegram-reset'");
    const refreshCall = source.indexOf("window.refreshDelegationStatus?.()", resetCall);
    expect(resetCall).toBeGreaterThan(-1);
    expect(refreshCall).toBeGreaterThan(resetCall);
  });
});
