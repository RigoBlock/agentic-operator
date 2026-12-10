// @vitest-environment jsdom
// @ts-nocheck

import { beforeEach, describe, expect, it } from "vitest";
import { getAiRequestParams, setAiSetting } from "../public/frontend/settings.js";

describe("Cloudflare model settings", () => {
  beforeEach(() => {
    localStorage.clear();
    setAiSetting("provider", "server");
    setAiSetting("model", "");
  });

  it("defaults server inference to DeepSeek V4.1 Flash", () => {
    expect(getAiRequestParams()).toEqual({ aiModel: "@cf/deepseek-ai/deepseek-v4.1-flash-1017" });
  });

  it("allows Kimi as an alternative without a provider-specific code path", () => {
    setAiSetting("model", "moonshotai/kimi-k3.1-pro-highspeed");
    expect(getAiRequestParams()).toEqual({ aiModel: "moonshotai/kimi-k3.1-pro-highspeed" });
  });
});
