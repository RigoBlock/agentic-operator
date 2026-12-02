import { describe, it, expect } from "vitest";
import { getProtectedRoutes } from "../src/middleware/x402.js";
import { getToolX402Price, DEFAULT_TOOL_X402_PRICE, DELEGATED_EXECUTION_X402_PRICE, TOOL_DEFINITIONS } from "../src/llm/tools.js";

describe("tool-owned x402 pricing", () => {
  it("derives protected route prices from the same tool definitions used by settlement", () => {
    const routes = getProtectedRoutes() as Record<string, {
      accepts: Array<{ price: string | ((context: any) => string) }>;
    }>;
    const cases = [
      ["GET /api/quote", "get_swap_quote"],
      ["POST /api/oracle/refresh", "refresh_oracle_feed"],
      ["GET /api/tools", "get_tool_menu"],
    ] as const;

    for (const [route, toolName] of cases) {
      expect(routes[route].accepts[0].price).toBe(getToolX402Price(toolName));
    }
    const directPrice = routes["POST /api/tools"].accepts[0].price;
    expect(typeof directPrice).toBe("function");
    const priceFor = (toolName: string) => typeof directPrice === "function"
      ? directPrice({ adapter: { getQueryParam: () => toolName } })
      : directPrice;
    expect(priceFor("some_future_tool")).toBe(DEFAULT_TOOL_X402_PRICE);
    expect(priceFor("get_swap_quote")).toBe("$0.0020");
    expect(priceFor("deploy_smart_pool")).toBe("$0.0026");
    expect(routes["POST /api/delegation/execute"].accepts[0].price).toBe(DELEGATED_EXECUTION_X402_PRICE);
  });

  it("uses a deployment-specific price, and the direct-tool default only when undeclared", () => {
    expect(getToolX402Price("deploy_smart_pool")).toBe("$0.0026");
    expect(getToolX402Price("some_future_tool")).toBe(DEFAULT_TOOL_X402_PRICE);
  });

  it("assigns a unique micro-USDC price to every base and skill tool", () => {
    const names = [
      ...TOOL_DEFINITIONS.map(tool => tool.function.name),
      "create_twap_order", "cancel_twap_order", "list_twap_orders",
      "create_nav_sync", "list_nav_syncs", "cancel_nav_sync",
    ];
    const prices = names.map(getToolX402Price);

    expect(new Set(names).size).toBe(names.length);
    expect(new Set(prices).size).toBe(names.length);
    expect(prices).not.toContain(DELEGATED_EXECUTION_X402_PRICE);
    expect(getToolX402Price("build_vault_swap")).not.toBe(DEFAULT_TOOL_X402_PRICE);
    expect(getToolX402Price("create_twap_order")).not.toBe(DEFAULT_TOOL_X402_PRICE);
  });
});
