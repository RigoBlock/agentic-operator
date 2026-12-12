import { isAddress, type Address } from "viem";
import type { Env, RequestContext } from "../../types.js";
import type { ToolResult } from "../client.js";
import {
  verifyAndRegisterContract,
  verifyAndRegisterToken,
} from "../../services/tokenResolver.js";
import { resolveChainName } from "../client.js";

export async function handle_verify_token(
  env: Env,
  ctx: RequestContext,
  args: Record<string, unknown>,
  _toolName: string,
): Promise<ToolResult> {
  const symbol = args.symbol as string;
  const identifier = args.identifier as string;
  if (!symbol || !identifier) {
    throw new Error("Both 'symbol' and 'identifier' are required.");
  }

  const chainName = resolveChainName(ctx.chainId);
  let address: Address;
  if (identifier.startsWith("0x")) {
    if (!isAddress(identifier)) {
      throw new Error("Invalid contract address. A contract address must be 0x followed by 40 hex characters.");
    }
    address = identifier as Address;
    await verifyAndRegisterContract(ctx.chainId, address, symbol);
  } else {
    address = await verifyAndRegisterToken(ctx.chainId, symbol, identifier);
  }

  return {
    message: `Verified ${symbol.toUpperCase()} = ${address} on ${chainName}. You can now retry the swap.`,
  };
}
