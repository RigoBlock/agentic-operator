/**
 * Runtime configuration — chain and token resolution.
 *
 * Chain ID and vault address are provided per-request from the frontend,
 * not from environment variables.
 */

import { defineChain } from "viem";
import {
  type Chain,
  base,
  mainnet,
  arbitrum,
  optimism,
  bsc,
  polygon,
  unichain,
  hyperliquid,
  sepolia,
  baseSepolia,
} from "viem/chains";
import { getEnv } from "./services/envContext.js";

/** Lighter EVM devnet (Axiom/OpenVM rollup) — private devnet, env-provided RPC. */
export const LIGHTER_DEVNET_CHAIN_ID = 19529;

/** Custom viem chain — not in viem/chains. The rpcUrls entry is a placeholder:
 *  the real transport URL always comes from getRpcUrl (LIGHTER_RPC_URL env).
 *  Multicall3 is deployed at the canonical address (verified on devnet) — viem's
 *  client.multicall (used by getVaultInfo and others) requires this declaration. */
const lighterDevnet = defineChain({
  id: LIGHTER_DEVNET_CHAIN_ID,
  name: "Lighter Devnet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: {
    default: { http: ["https://rpc.lighter-devnet.invalid"] },
  },
  contracts: {
    multicall3: {
      address: "0xcA11bde05977b3631167028862bE2a173976CA11",
      blockCreated: 0,
    },
  },
});

const chainMap: Record<number, Chain> = {
  1: mainnet,
  10: optimism,
  56: bsc,
  130: unichain,
  137: polygon,
  999: hyperliquid,
  8453: base,
  42161: arbitrum,
  19529: lighterDevnet,
  11155111: sepolia,
  84532: baseSepolia,
};

/** Supported mainnet chains (for the frontend chain selector) */
export const SUPPORTED_CHAINS = [
  { id: 1, name: "Ethereum", shortName: "ethereum" },
  { id: 8453, name: "Base", shortName: "base" },
  { id: 42161, name: "Arbitrum", shortName: "arbitrum" },
  { id: 10, name: "Optimism", shortName: "optimism" },
  { id: 137, name: "Polygon", shortName: "polygon" },
  { id: 56, name: "BNB Chain", shortName: "bsc" },
  { id: 130, name: "Unichain", shortName: "unichain" },
  { id: 999, name: "HyperEVM", shortName: "hyperevm" },
];

/** Testnet chains (only shown when testnet mode is on). Lighter Devnet is the default testnet. */
export const TESTNET_CHAINS = [
  { id: LIGHTER_DEVNET_CHAIN_ID, name: "Lighter Devnet", shortName: "lighter" },
  { id: 11155111, name: "Sepolia", shortName: "sepolia" },
];

export function getChain(chainId: number): Chain {
  const chain = chainMap[chainId];
  if (!chain) throw new Error(`Unsupported chain ID: ${chainId}`);
  return chain;
}

/** Resolve a chain name, shortName, or numeric ID string to a chain ID number.
 *  Accepts: "base", "Base", "8453", "arbitrum", "42161", etc. */
export function resolveChainId(chainArg: string): number {
  const num = Number(chainArg);
  if (!Number.isNaN(num) && chainMap[num]) return num;
  const allChains = [...SUPPORTED_CHAINS, ...TESTNET_CHAINS];
  const match = allChains.find(
    (c) =>
      c.name.toLowerCase() === chainArg.toLowerCase() ||
      c.shortName.toLowerCase() === chainArg.toLowerCase(),
  );
  if (!match) {
    throw new Error(
      `Unknown chain: ${chainArg}. Supported: ${allChains.map((c) => `${c.shortName} (${c.id})`).join(", ")}`,
    );
  }
  return match.id;
}

/** Resolve a chain ID to a human-readable chain name. */
export function resolveChainName(chainId: number): string {
  const allChains = [...SUPPORTED_CHAINS, ...TESTNET_CHAINS];
  const match = allChains.find(c => c.id === chainId);
  return match?.name || `Chain ${chainId}`;
}

/**
 * Alchemy network slugs for each chain.
 * Chains not listed here use their default public RPC (see PUBLIC_RPC_URLS).
 */
export const ALCHEMY_NETWORK: Record<number, string> = {
  1: "eth-mainnet",
  10: "opt-mainnet",
  56: "bnb-mainnet",
  130: "unichain-mainnet",
  137: "polygon-mainnet",
  999: "hyperliquid-mainnet",
  8453: "base-mainnet",
  42161: "arb-mainnet",
  11155111: "eth-sepolia",
  84532: "base-sepolia",
};

/** Chains without Alchemy support that use a public RPC instead (no API key). */
const PUBLIC_RPC_URLS: Record<number, string> = {};

/** Reads ALCHEMY_API_KEY from the active Cloudflare Worker env (set per request
 *  via AsyncLocalStorage) and falls back to `process.env` for tests/local scripts.
 *  This avoids threading a parameter through every call site while working in the
 *  Worker runtime, where secrets are not available on `process.env`.
 */

/** Get the alchemy RPC URL for a chain */
export function getRpcUrl(chainId: number): string {
  if (chainId === LIGHTER_DEVNET_CHAIN_ID) {
    // Private devnet RPC — no Alchemy support, URL comes straight from env.
    const url = getEnv()?.LIGHTER_RPC_URL ?? process.env.LIGHTER_RPC_URL;
    if (!url) {
      throw new Error(
        "LIGHTER_RPC_URL is not configured. Lighter Devnet on-chain operations require the private devnet RPC URL.",
      );
    }
    return url;
  }

  const publicUrl = PUBLIC_RPC_URLS[chainId];
  if (publicUrl) return publicUrl;

  const alchemyKey = getEnv()?.ALCHEMY_API_KEY ?? process.env.ALCHEMY_API_KEY;

  if (!alchemyKey) {
    throw new Error(
      "ALCHEMY_API_KEY is not configured. On-chain operations require an Alchemy RPC key.",
    );
  }

  return `https://${ALCHEMY_NETWORK[chainId]}.g.alchemy.com/v2/${alchemyKey}`;
}

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as `0x${string}`;

/** Per-chain minimum balance for the agent wallet.
 *
 * This is a rough UI indicator used by the /balance endpoint to show
 * "sufficient" vs "low" in the delegation panel. The ACTUAL balance
 * check happens at execution time using real gas estimation.
 *
 * L2s are extremely cheap (~$0.001-0.01 per tx), so the minimum is tiny.
 * L1/Polygon/BSC have higher base fees.
 */
export const MIN_BALANCE: Record<number, bigint> = {
  1:        500_000_000_000_000n,    // 0.0005 ETH  — L1 Ethereum
  10:       1_000_000_000_000n,      // 0.000001 ETH — Optimism
  56:       500_000_000_000_000n,    // 0.0005 BNB  — BSC
  130:      1_000_000_000_000n,      // 0.000001 ETH — Unichain
  137:      50_000_000_000_000_000n, // 0.05 POL    — Polygon
  8453:     1_000_000_000_000n,      // 0.000001 ETH — Base
  42161:    1_000_000_000_000n,      // 0.000001 ETH — Arbitrum
  999:      1_000_000_000_000_000n,  // 0.001 HYPE — HyperEVM
  // Testnets
  11155111: 500_000_000_000_000n,    // 0.0005 ETH  — Sepolia
  84532:    1_000_000_000_000n,      // 0.000001 ETH — Base Sepolia
  19529:    1_000_000_000_000n,      // 0.000001 ETH — Lighter Devnet (gas ~0.01 gwei)
};

/** Block explorer transaction URLs per chain. */
export const EXPLORER_TX_URL: Record<number, string> = {
  1: "https://etherscan.io/tx/",
  10: "https://optimistic.etherscan.io/tx/",
  56: "https://bscscan.com/tx/",
  130: "https://uniscan.xyz/tx/",
  137: "https://polygonscan.com/tx/",
  8453: "https://basescan.org/tx/",
  42161: "https://arbiscan.io/tx/",
  999: "https://hyperevmscan.io/tx/",
  11155111: "https://sepolia.etherscan.io/tx/",
  84532: "https://sepolia.basescan.org/tx/",
};

/** Resolve the block explorer transaction-URL base for a chain.
 *  Most chains have a static entry; Lighter Devnet's explorer is a private
 *  devnet URL injected via env — returns undefined when it is not configured. */
export function getExplorerTxUrl(chainId: number): string | undefined {
  if (chainId === LIGHTER_DEVNET_CHAIN_ID) {
    const base = getEnv()?.LIGHTER_DEVNET_BROWSER_URL ?? process.env.LIGHTER_DEVNET_BROWSER_URL;
    return base ? `${base.replace(/\/+$/, "")}/tx/` : undefined;
  }
  return EXPLORER_TX_URL[chainId];
}

/** Native token symbol per chain. Used to derive wrapped-native mappings dynamically. */
export const NATIVE_TOKEN: Record<number, string> = {
  1: "ETH", 10: "ETH", 130: "ETH", 8453: "ETH", 42161: "ETH",
  56: "BNB", 137: "POL", 999: "HYPE",
  19529: "ETH", // Lighter Devnet
};

/** Get the native token symbol for a chain (e.g., "ETH", "BNB", "POL"). */
export function getNativeTokenSymbol(chainId: number): string {
  return NATIVE_TOKEN[chainId] || "ETH";
}

/**
 * Get the wrapped-native token address for a chain.
 * Derives from TOKEN_MAP using the convention W${nativeSymbol} (e.g., WETH, WBNB, WPOL).
 * This is the single source of truth — oraclePrice.ts and swapShield.ts consume this
 * instead of maintaining their own hardcoded maps.
 */
export function getWrappedNativeAddress(chainId: number): `0x${string}` | undefined {
  const nativeSymbol = getNativeTokenSymbol(chainId);
  return TOKEN_MAP[chainId]?.[`W${nativeSymbol}`];
}

/** Well-known token addresses per chain (extendable) */
export const TOKEN_MAP: Record<number, Record<string, `0x${string}`>> = {
  1: {
    // Ethereum Mainnet
    ETH: "0x0000000000000000000000000000000000000000",
    WETH: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    DAI: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
    WBTC: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
    GRG: "0x4FbB350052Bca5417566f188eB2EBCE5b19BC964",
    XAUT: "0x68749665FF8D2d112Fa859AA293F07A622782F38",
  },
  10: {
    // Optimism
    ETH: "0x0000000000000000000000000000000000000000",
    WETH: "0x4200000000000000000000000000000000000006",
    USDC: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
    "USDC.E": "0x7F5c764cBc14f9669B88837ca1490cCa17c31607",
    USDT: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58",
    DAI: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
    WBTC: "0x68f180fcCe6836688e9084f035309E29Bf0A2095",
    GRG: "0xecf46257ed31c329f204eb43e254c609dee143b3",
  },
  56: {
    // BNB Chain (BSC)
    BNB: "0x0000000000000000000000000000000000000000",
    WBNB: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
    ETH: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8",
    WETH: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8",
    USDT: "0x55d398326f99059fF775485246999027B3197955",
    USDC: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
    BUSD: "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56",
    DAI: "0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3",
    GRG: "0x3b3E4b4741e91aF52d0e9ad8660573E951c88524",
  },
  130: {
    // Unichain
    ETH: "0x0000000000000000000000000000000000000000",
    WETH: "0x4200000000000000000000000000000000000006",
    USDC: "0x078D782b760474a361dDA0AF3839290b0EF57AD6",
    GRG: "0x03c2868c6d7fd27575426f395ee081498b1120dd",
  },
  137: {
    // Polygon
    POL: "0x0000000000000000000000000000000000000000",
    MATIC: "0x0000000000000000000000000000000000000000",
    WMATIC: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
    WPOL: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270",
    ETH: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619",
    WETH: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619",
    USDC: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  },
  8453: {
    // Base Mainnet
    ETH: "0x0000000000000000000000000000000000000000",
    WETH: "0x4200000000000000000000000000000000000006",
    USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    USDbC: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA",
    DAI: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb",
    GRG: "0x09188484e1ab980daef53a9755241d759c5b7d60",
  },
  42161: {
    // Arbitrum One
    ETH: "0x0000000000000000000000000000000000000000",
    WETH: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    "USDC.E": "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8",
    USDT: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
    DAI: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
    WBTC: "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f",
    ARB: "0x912CE59144191C1204E64559FE8253a0e49E6548",
    LINK: "0xf97f4df75e6c8e0ce7fec36ad7c4e12f3a1c33d8",
    UNI: "0xFa7F8980b0f1E64A2062791cc3b0871572f1F7f0",
    XAUT: "0x40461291347e1eCbb09499F3371D3f17f10d7159",
    GRG: "0x7F4638A58C0615037deCc86f1daE60E55fE92874",
  },
  999: {
    // HyperEVM (Hyperliquid L1) — USDC-only pool support per AHyperliquid
    HYPE: "0x0000000000000000000000000000000000000000",
    WHYPE: "0x5555555555555555555555555555555555555555",
    USDC: "0xb88339CB7199b77E23DB6E890353E22632Ba630f",
  },
  11155111: {
    // Sepolia Testnet
    ETH: "0x0000000000000000000000000000000000000000",
    WETH: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
  },
  84532: {
    // Base Sepolia
    ETH: "0x0000000000000000000000000000000000000000",
    WETH: "0x4200000000000000000000000000000000000006",
  },
  19529: {
    // Lighter Devnet — Rigoblock protocol deployed, no DEX/oracle tokens.
    // USDC is the pool base token for the ALighter integration (assetIndex 3).
    ETH: "0x0000000000000000000000000000000000000000",
    USDC: "0xf2A5728d366c6d0f764Af612cD47F3608E2B4d5B",
  },
};

/**
 * Rigoblock Staking Proxy addresses per chain.
 * endEpoch() is called directly on the staking proxy (not through the vault adapter).
 * Source: https://github.com/RigoBlock/v3-contracts/blob/development/src/utils/constants.ts
 */
export const STAKING_PROXY: Record<number, `0x${string}`> = {
  1: "0x730dDf7b602dB822043e0409d8926440395e07fE",
  10: "0xB844bDCC64a748fDC8c9Ee74FA4812E4BC28FD70",
  56: "0xa4a94cCACa8ccCdbCD442CF8eECa0cd98f69e99e",
  130: "0x550Ed0bFFdbE38e8Bd33446D5c165668Ea071643",
  137: "0xC87d1B952303ae3A9218727692BAda6723662dad",
  8453: "0xc758Ea84d6D978fe86Ee29c1fbD47B4F302F1992",
  42161: "0xD495296510257DAdf0d74846a8307bf533a0fB48",
};

import { resolveTokenBySymbol, verifyAndRegisterContract } from "./services/tokenResolver.js";

/**
 * Sanitise error messages before they reach the user or LLM.
 *
 * Strips:
 *  - Alchemy / RPC URLs that embed API keys
 *  - Any string that looks like a bare API key (32+ hex/base64 chars)
 *  - Full viem "HTTP request failed" stack (keeps only the Details line)
 */
export function sanitizeError(raw: string): string {
  // 0. Preserve CoinGecko diagnostic URLs so users can see the exact endpoint
  //    that failed. They contain no secrets and are useful for debugging.
  const cgUrls: string[] = [];
  raw = raw.replace(/https?:\/\/[^\s"')\/]*coingecko\.com[^\s"')]*/g, (match) => {
    cgUrls.push(match);
    return `__CG_URL_${cgUrls.length - 1}__`;
  });

  // 1. Collapse the verbose viem "HTTP request failed" block into just the details
  const viemMatch = raw.match(/Details:\s*(.+?)(?:\n|$)/i);
  if (viemMatch) {
    // Still sanitise the extracted detail text (step 2 below)
    raw = viemMatch[1].trim();
  }

  // 2. Strip full RPC URLs (contain the API key in the path)
  raw = raw.replace(/https?:\/\/[^\s"')]+/g, "[RPC_URL]");

  // 3. Strip standalone API-key-like strings (32+ alnum chars WITHOUT a 0x prefix).
  //    Preserves Ethereum addresses (0x-prefixed) while redacting bare keys.
  //    Negative lookahead (?!0x) prevents matching words that start with "0x".
  raw = raw.replace(/\b(?!0x)[A-Za-z0-9_-]{32,}\b/g, "[REDACTED]");

  // Restore CoinGecko URLs
  cgUrls.forEach((url, i) => {
    raw = raw.replace(`__CG_URL_${i}__`, url);
  });

  return raw;
}

export function getTokenSymbol(chainId: number, address: string): string | undefined {
  const lower = address.toLowerCase();
  if (lower === "0x0000000000000000000000000000000000000000" ||
    lower === "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee") {
    return getNativeTokenSymbol(chainId);
  }
  return Object.entries(TOKEN_MAP[chainId] || {})
    .find(([, tokenAddress]) => tokenAddress.toLowerCase() === lower)?.[0];
}

/**
 * Resolve a token symbol or address to a contract address.
 *
 * 1. Verify and register direct contract addresses (native sentinels excluded)
 * 2. Check static TOKEN_MAP (fast, no network call)
 * 3. Fall back to CoinGecko dynamic lookup
 */
export async function resolveTokenAddress(
  chainId: number,
  symbolOrAddress: string,
): Promise<`0x${string}`> {
  if (symbolOrAddress.startsWith("0x") && symbolOrAddress.length === 42) {
    const lower = symbolOrAddress.toLowerCase();
    if (lower !== "0x0000000000000000000000000000000000000000" && lower !== "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee") {
      await verifyAndRegisterContract(chainId, symbolOrAddress as `0x${string}`);
    }
    return symbolOrAddress as `0x${string}`;
  }

  // Fast path: check static map
  const map = TOKEN_MAP[chainId];
  const staticAddr = map?.[symbolOrAddress.toUpperCase()];
  if (staticAddr) return staticAddr;

  // Dynamic lookup via CoinGecko
  return resolveTokenBySymbol(chainId, symbolOrAddress);
}
