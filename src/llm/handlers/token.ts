import { isAddress, type Address } from "viem";
import type { Env, RequestContext } from "../../types.js";
import type { ToolResult } from "../client.js";
import {
  registerVerifiedTokenAddress,
  verifyAndRegisterToken,
} from "../../services/tokenResolver.js";
import { getRpcProvider } from "../../services/rpcClient.js";
import { ERC20_ABI } from "../../abi/erc20.js";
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
    let onchainName: string;
    let onchainSymbol: string;
    try {
      const client = getRpcProvider(ctx.chainId);
      [onchainName, onchainSymbol] = await Promise.all([
        client.readContract({
          address,
          abi: ERC20_ABI,
          functionName: "name",
          blockTag: "latest",
        }) as Promise<string>,
        client.readContract({
          address,
          abi: ERC20_ABI,
          functionName: "symbol",
          blockTag: "latest",
        }) as Promise<string>,
      ]);
    } catch {
      throw new Error(`No readable ERC-20 contract was found at ${identifier} on ${chainName}. Check the address and chain.`);
    }
    if (onchainSymbol.toUpperCase() !== symbol.toUpperCase()) {
      throw new Error(`The contract on ${chainName} reports symbol ${onchainSymbol}, not ${symbol.toUpperCase()}.`);
    }
    await registerVerifiedTokenAddress(ctx.chainId, symbol, address, onchainName || symbol.toUpperCase());
  } else {
    address = await verifyAndRegisterToken(ctx.chainId, symbol, identifier);
  }

  return {
    message: `Verified ${symbol.toUpperCase()} = ${address} on ${chainName}. You can now retry the swap.`,
  };
}
