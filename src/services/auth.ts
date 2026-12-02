/**
 * Operator authentication — signature-based access gating.
 *
 * Only Rigoblock vault owners can use the AI assistant.
 * Flow:
 *   1. Frontend: user signs a human-readable message (wallet-wide, not vault-specific, chain-independent)
 *   2. Backend: verifies signature → checks vault ownership across ALL supported chains
 *   3. Verified operators can use chat/quote endpoints
 *
 * The auth signature proves wallet ownership. Vault ownership is checked
 * across all supported chains so a vault on Ethereum mainnet grants access
 * even when the user is trading on Base.
 *
 * Signatures are valid for 24 hours.
 */

import { verifyMessage, isAddress, sha256, type Address, type Hex } from "viem";
import { isVaultOwner } from "./vault.js";
import { SUPPORTED_CHAINS, TESTNET_CHAINS } from "../config.js";
import { getEnv } from "./envContext.js";
import type { Context } from "hono";
import type { AppVariables, Env } from "../types.js";

const AUTH_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

// ── Session tokens ────────────────────────────────────────────────────
//
// A verified auth signature is REDEEMED ONCE for an opaque session token
// (KV-gated; without KV the legacy replayable-behavior remains, dev only).
// The raw (address, signature, timestamp) triple alone no longer skips
// payment in production: a captured signature yields nothing once redeemed.
// Sessions are bound to a salted hash of (device ID, User-Agent). Header
// redemption is idempotent per device for concurrent page-load requests; raw
// body signatures are accepted once and never reissued.

const SESSION_TTL_SEC = 24 * 60 * 60;
const AUTH_SESSION_VERSION = 3;
const SESSION_KV_PREFIX = "sess:";
const REDEEM_KV_PREFIX = "sess-redeem:";

/**
 * Pepper for the network hash. Not a secret against code access — it only
 * ensures a KV dump exposes hashes, not raw device IDs / user-agent strings.
 */
const NETWORK_HASH_PEPPER = "rigoblock-network-hash-v1";

/**
 * Salted hash binding a session to the caller's device context: the
 * client-generated `x-device-id` (a random per-browser-profile ID the
 * frontend persists and sends on every request) plus the User-Agent.
 *
 * Deliberately NOT bound to the egress IP: `cf-connecting-ip` rotates
 * between connections on IPv6 privacy extensions and dual-stack v4/v6
 * clients, so an IP-bound session failed on every other request and looped
 * the user through continuous re-signs. The device ID is stable across IP
 * changes while still scoping the token to one browser profile.
 */
export function computeNetworkHash(deviceId: string, userAgent: string): string {
  return sha256(
    (NETWORK_HASH_PEPPER + "|" + deviceId + "|" + userAgent) as Hex,
  );
}

interface SessionRecord {
  address: string;
  networkHash: string;
  createdAt: number;
  version: number;
}

export async function mintSessionToken(
  kv: KVNamespace,
  operatorAddress: string,
  networkHash: string,
): Promise<string> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = ("0x" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")) as Hex;
  const record: SessionRecord = {
    address: operatorAddress.toLowerCase(),
    networkHash,
    createdAt: Date.now(),
    version: AUTH_SESSION_VERSION,
  };
  await kv.put(SESSION_KV_PREFIX + sha256(token), JSON.stringify(record), {
    expirationTtl: SESSION_TTL_SEC,
  });
  return token;
}

/**
 * Validate a session token against the caller's network hash.
 * Returns the bound operator address, or null when unknown / expired /
 * presented from a different network (caller must re-authenticate).
 */
export async function verifySessionToken(
  kv: KVNamespace,
  token: string,
  networkHash: string,
): Promise<{ address: string } | null> {
  if (!token || !/^0x[0-9a-fA-F]{64}$/.test(token)) return null;
  let record: SessionRecord | null = null;
  try {
    record = await kv.get<SessionRecord>(SESSION_KV_PREFIX + sha256(token as Hex), "json");
  } catch {
    return null;
  }
  if (!record || !record.address || record.version !== AUTH_SESSION_VERSION) return null;
  if (record.networkHash && record.networkHash !== networkHash) return null;
  return { address: record.address };
}

export type RedemptionResult =
  | { status: "minted"; token: string }
  | { status: "reissued"; token: string }
  | { status: "network-mismatch" };

interface RedemptionRecord {
  sessionToken: string;
  networkHash: string;
}

/**
 * Redeem a verified auth signature for a session token.
 * First presentation from a network mints a fresh session; re-presentation
 * from the SAME network re-issues the same session (idempotent — concurrent
 * page-load requests share one signature); presentation from a DIFFERENT
 * network is rejected. The redemption record outlives the signature's own
 * validity, so an expired signature can never be redeemed again.
 */
export async function redeemSignatureForSession(
  kv: KVNamespace,
  authSignature: string,
  authTimestamp: number,
  networkHash: string,
  mint: () => Promise<string>,
  allowReissue = true,
): Promise<RedemptionResult> {
  const now = Date.now();
  const remainingMs = authTimestamp + AUTH_EXPIRY_MS - now;
  const ttlSec = Math.max(60, Math.min(SESSION_TTL_SEC, Math.floor(remainingMs / 1000)));
  const rKey = REDEEM_KV_PREFIX + sha256(authSignature as Hex);
  const existing = await kv.get<RedemptionRecord>(rKey, "json");
  if (existing?.sessionToken) {
    if (!allowReissue) {
      throw new AuthError("Signature already used. Authenticate with the issued session token or sign again.", 401);
    }
    if (existing.networkHash === networkHash) {
      return { status: "reissued", token: existing.sessionToken };
    }
    return { status: "network-mismatch" };
  }
  const token = await mint();
  const record: RedemptionRecord = { sessionToken: token, networkHash };
  await kv.put(rKey, JSON.stringify(record), { expirationTtl: ttlSec });
  return { status: "minted", token };
}

/**
 * In-memory cache for verified operator+vault ownership.
 * Key: `${operator}:${vault}` (lowercased), Value: expiry timestamp.
 * Avoids 8+ RPC calls (one per chain) on every single chat message.
 */
const ownershipCache = new Map<string, number>();
const OWNERSHIP_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Cryptographic signature/ownership verification only. Route handlers must use
 * verifyOperatorRequestAuth so raw signatures are also redeemed exactly once.
 */

/**
 * Build the exact message the frontend must sign.
 * Wallet-wide — NOT tied to any specific vault or chain.
 * Human-readable so the wallet UI shows a clear description of what is being signed.
 *
 * The timestamp is included in the message to prevent signature replay attacks.
 * An attacker who steals a signature cannot replay it with a fresh timestamp,
 * because the timestamp is cryptographically bound to the signature.
 */
export function buildAuthMessage(_address: string, timestamp?: number): string {
  if (timestamp !== undefined) {
    return [
      "Welcome to Rigoblock Operator",
      "",
      "Sign this message to verify your wallet and access your smart pool assistant.",
      `Session version: ${AUTH_SESSION_VERSION}`,
      "",
      `Timestamp: ${timestamp}`,
    ].join("\n");
  }
  // Legacy format (deprecated — kept for transition period only)
  return [
    "Welcome to Rigoblock Operator",
    "",
    "Sign this message to verify your wallet and access your smart pool assistant.",
  ].join("\n");
}

export interface AuthParams {
  operatorAddress: string;
  vaultAddress?: string;
  authSignature: string;
  authTimestamp: number;
  /** Check this chain first before trying all others (avoids unnecessary RPC calls). */
  preferredChainId?: number;
}

/**
 * Shared signature verification — throws AuthError with specific messages.
 * Used by both verifyOperatorAuth (route handlers) and verifyOperatorSignatureOnly (middleware).
 */
async function _verifyOperatorSignature(
  operatorAddress: string,
  authSignature: string,
  authTimestamp: number,
): Promise<void> {
  if (!operatorAddress || !authSignature || authTimestamp == null) {
    throw new AuthError("Wallet not connected. Connect your wallet and sign to authenticate.", 401);
  }

  if (
    typeof authTimestamp !== "number" ||
    !Number.isFinite(authTimestamp) ||
    !Number.isInteger(authTimestamp)
  ) {
    throw new AuthError("Invalid auth timestamp. Expected an integer timestamp in milliseconds.", 401);
  }

  const now = Date.now();
  if (now - authTimestamp > AUTH_EXPIRY_MS) {
    throw new AuthError("Authentication expired. Please reconnect your wallet.", 401);
  }
  if (authTimestamp > now + 60_000) {
    throw new AuthError("Invalid auth timestamp (future).", 401);
  }

  if (!isAddress(operatorAddress)) {
    throw new AuthError(
      "Invalid operator address format. Expected a valid EVM address (0x + 40 hex chars).",
      400,
    );
  }

  try {
    const message = buildAuthMessage(operatorAddress, authTimestamp);
    const valid = await verifyMessage({
      address: operatorAddress as Address,
      message,
      signature: authSignature as `0x${string}`,
    });
    if (!valid) {
      throw new AuthError(
        "Signature verification failed. The signature does not match the operator address or the timestamp. " +
        "Ensure your client includes the authTimestamp in the signed message.",
        403,
      );
    }
  } catch (err) {
    if (err instanceof AuthError) throw err;
    throw new AuthError(
      "Invalid signature format: " +
      (err instanceof Error ? err.message : "signature could not be decoded") +
      ". Ensure the authSignature is a valid 65-byte EIP-191 hex string.",
      401,
    );
  }
}

/**
 * Lightweight signature verification — returns boolean instead of throwing.
 * Used by operator-auth middleware before session redemption.
 *
 * The client-facing 401 is intentionally generic; the real rejection reason is
 * logged server-side (worker contexts only) so misconfigurations and regressions
 * are visible in production logs.
 */
export async function verifyOperatorSignatureOnly(
  operatorAddress: string,
  authSignature: string,
  authTimestamp: number,
): Promise<boolean> {
  try {
    await _verifyOperatorSignature(operatorAddress, authSignature, authTimestamp);
    return true;
  } catch (err) {
    if (getEnv()) {
      console.warn(
        `[auth] operator signature rejected for ${operatorAddress}: ${err instanceof Error ? err.message : err}`,
      );
    }
    return false;
  }
}

/**
 * Verify that the caller is an authenticated vault operator.
 * 1. Verify signature via _verifyOperatorSignature
 * 2. Verify signer is the vault owner on ANY supported chain
 *
 * Throws descriptive AuthError on failure.
 */
export async function verifyOperatorAuth(params: AuthParams): Promise<void> {
  const { operatorAddress, vaultAddress, authSignature, authTimestamp } = params;
  await _verifyOperatorSignature(operatorAddress, authSignature, authTimestamp);

  // Vault ownership check — skip when no vault is provided (operator-scoped tools
  // like set_swap_shield_tolerance don't require a vault context).
  if (!vaultAddress) {
    return; // signature verified, no vault to own
  }
  if (!isAddress(vaultAddress)) {
    throw new AuthError(
      "Invalid vault address format. Expected a valid EVM address (0x + 40 hex chars).",
      400,
    );
  }

  await checkVaultOwnership(operatorAddress, vaultAddress as Address, params.preferredChainId);
}

/**
 * Request-level operator auth. Middleware-authenticated requests use their
 * session/redemption proof only. Raw body signatures are verified, redeemed
 * once for a device-bound session, and rejected on every later presentation.
 */
export async function verifyOperatorRequestAuth(
  c: Context<{ Bindings: Env; Variables: AppVariables }>,
  params: AuthParams,
): Promise<void> {
  const headerAuth = c.get("operatorAuth");
  if (headerAuth) {
    if (headerAuth.address.toLowerCase() !== params.operatorAddress.toLowerCase()) {
      throw new AuthError("Operator address does not match the authenticated session.", 401);
    }
    await verifyOperatorOwnership({
      operatorAddress: headerAuth.address,
      vaultAddress: params.vaultAddress,
      preferredChainId: params.preferredChainId,
    });
    return;
  }

  await verifyOperatorAuth(params);
  if (!c.env.KV) return;

  const rawDeviceId = c.req.header("x-device-id") || "";
  const deviceId = /^0x[0-9a-fA-F]{32}$/.test(rawDeviceId) ? rawDeviceId.toLowerCase() : "";
  const networkHash = computeNetworkHash(deviceId, c.req.header("user-agent") || "");
  const redemption = await redeemSignatureForSession(
    c.env.KV,
    params.authSignature,
    params.authTimestamp,
    networkHash,
    () => mintSessionToken(c.env.KV, params.operatorAddress, networkHash),
    false,
  );
  if (redemption.status === "network-mismatch") {
    throw new AuthError("Signature already used. Please sign again to authenticate this device.", 401);
  }
  c.set("operatorAuthVerified", true);
  c.set("operatorAuth", {
    address: params.operatorAddress,
    signature: params.authSignature,
    timestamp: params.authTimestamp,
  });
  c.header("X-Session-Token", redemption.token);
  c.header(
    "Set-Cookie",
    `rb_session=${redemption.token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_SEC}`,
  );
}

/**
 * Vault-ownership check WITHOUT a signature — for requests the x402
 * middleware already authenticated via a session token. The middleware is
 * the credential gate; here we only prove the session's address owns the
 * request's vault (or skip when no vault is provided, same as
 * verifyOperatorAuth).
 */
export async function verifyOperatorOwnership(params: {
  operatorAddress: string;
  vaultAddress?: string;
  preferredChainId?: number;
}): Promise<void> {
  if (!params.vaultAddress) return;
  if (!isAddress(params.operatorAddress) || !isAddress(params.vaultAddress)) {
    throw new AuthError("Invalid operator or vault address format.", 400);
  }
  await checkVaultOwnership(
    params.operatorAddress,
    params.vaultAddress as Address,
    params.preferredChainId,
  );
}

/**
 * Shared ownership logic used by verifyOperatorAuth and verifyOperatorOwnership.
 */
async function checkVaultOwnership(
  operatorAddress: string,
  vaultAddress: Address,
  preferredChainId?: number,
): Promise<void> {
  // Check ownership cache first — avoids 8+ RPC calls per message
  const cacheKey = `${operatorAddress.toLowerCase()}:${vaultAddress.toLowerCase()}`;
  const cachedExpiry = ownershipCache.get(cacheKey);
  if (cachedExpiry && Date.now() < cachedExpiry) {
    return; // ownership recently verified
  }
  // Negative cache: confirmed non-owners skip the RPC fan-out
  const nonOwnerKey = `nonowner:${cacheKey}`;
  const cachedNonOwner = ownershipCache.get(nonOwnerKey);
  if (cachedNonOwner && Date.now() < cachedNonOwner) {
    throw new AuthError(
      `Access denied: ${operatorAddress.slice(0, 6)}…${operatorAddress.slice(-4)} is not the owner of vault ${vaultAddress.slice(0, 6)}…${vaultAddress.slice(-4)} on any supported chain.`,
      403,
    );
  }

  // 4. Check vault ownership — preferred chain first, then the rest in parallel.
  //    This avoids 8 parallel RPC calls when the vault is on the selected chain.
  if (preferredChainId) {
    try {
      const isOwner = await isVaultOwner(preferredChainId, vaultAddress as Address, operatorAddress as Address);
      if (isOwner) {
        ownershipCache.set(cacheKey, Date.now() + OWNERSHIP_CACHE_TTL_MS);
        return;
      }
    } catch {
      // Vault may not exist on this chain — fall through to check others
    }
  }

  // Fall back: check all OTHER supported chains in parallel
  const allChains = [...SUPPORTED_CHAINS, ...TESTNET_CHAINS].filter(
    (c) => c.id !== preferredChainId,
  );
  const ownerChecks = allChains.map(async (chain) => {
    try {
      return await isVaultOwner(chain.id, vaultAddress as Address, operatorAddress as Address);
    } catch {
      // Chain RPC failure or vault doesn't exist on this chain — skip
      return false;
    }
  });

  const results = await Promise.all(ownerChecks);
  const isOwnerOnAny = results.some(Boolean);

  if (!isOwnerOnAny) {
    ownershipCache.set(nonOwnerKey, Date.now() + OWNERSHIP_CACHE_TTL_MS);
    throw new AuthError(
      `Access denied: ${operatorAddress.slice(0, 6)}…${operatorAddress.slice(-4)} is not the owner of vault ${vaultAddress.slice(0, 6)}…${vaultAddress.slice(-4)} on any supported chain. Only the vault operator can use this assistant.`,
      403,
    );
  }

  // Cache successful verification
  ownershipCache.set(cacheKey, Date.now() + OWNERSHIP_CACHE_TTL_MS);
}

/**
 * Custom error with HTTP status code.
 */
export class AuthError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "AuthError";
    this.status = status;
  }
}
