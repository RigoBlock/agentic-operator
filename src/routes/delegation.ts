/**
 * Delegation routes — POST /api/delegation/*
 *
 * API endpoints for managing vault-based delegation between the pool operator
 * and the agent wallet.
 *
 * The operator delegates specific vault function selectors to the agent by
 * calling vault.updateDelegation(delegations) on-chain.
 *
 * Routes:
 *   POST /api/delegation/setup    → Prepare delegation (returns unsigned delegate() tx)
 *   POST /api/delegation/confirm  → Confirm delegation tx was sent on-chain
 *   POST /api/delegation/revoke   → Prepare revocation (returns unsigned revoke tx + clears KV)
 *   GET  /api/delegation/status   → Check delegation status (KV + on-chain)
 *   GET  /api/delegation/balance  → Check agent wallet ETH balance
 *   DELETE /api/delegation/operation/:id → Cancel a stored operation
 */

import { Hono } from "hono";
import type { Env, AppVariables } from "../types.js";
import { verifyOperatorRequestAuth, verifyOperatorOwnership, AuthError } from "../services/auth.js";
import {
  prepareDelegation,
  confirmDelegation,
  revokeDelegation,
  revokeDelegationOnChain,
  getDelegationConfig,
  saveDelegationConfig,
  getActiveChains,
  getDelegableSelectors,
  checkDelegationOnChain,
  getChainDelegatee,
  prepareRevocation,
} from "../services/delegation.js";
import { getAgentWalletInfo, syncAgentWallet, createAgentWallet, deleteAgentWallet } from "../services/agentWallet.js";
import { SUPPORTED_CHAINS } from "../config.js";
import { checkAgentBalance, checkPendingTxStatus, executeStoredSimulation, formatOutcomesMarkdown } from "../services/execution.js";
import { ExecutionError } from "../services/executionError.js";
import { sanitizeError } from "../config.js";
import { getTelegramUser, getTelegramUserIdByAddress } from "../services/telegramPairing.js";
import { TELEGRAM_AGENT_NAME } from "../services/telegram.js";
import { getAgentByName } from "agents";
import { cancelPendingOperation } from "../services/pendingOperation.js";
import type { Address, Hex } from "viem";

const delegation = new Hono<{ Bindings: Env; Variables: AppVariables }>();

/**
 * POST /api/delegation/setup
 *
 * Create agent wallet (if needed) and return an unsigned updateDelegation() tx
 * for the operator to sign and send from their wallet.
 *
 * Body: { operatorAddress, vaultAddress, chainId, authSignature, authTimestamp }
 */
delegation.post("/setup", async (c) => {
  try {
    const body = await c.req.json<{
      operatorAddress: string;
      vaultAddress: string;
      chainId: number;
      authSignature: string;
      authTimestamp: number;
      /** Missing selectors from a prior /status call — avoids a duplicate on-chain check. */
      undelegatedSelectors?: string[];
    }>();

    // Auth gate
    await verifyOperatorRequestAuth(c, {
      operatorAddress: body.operatorAddress,
      vaultAddress: body.vaultAddress,
      authSignature: body.authSignature,
      authTimestamp: body.authTimestamp,
      preferredChainId: body.chainId,
    });

    // Determine which selectors to include in the updateDelegation call.
    // updateDelegation is additive — only pass missing selectors for delta updates.
    // If the caller already has them from a /status response, use those directly.
    // Otherwise fall back to a fresh on-chain check (first-time setup has no prior status).
    // The expected set is resolved against the chain's Authority: only selectors
    // with an adapter mapping on this chain are ever delegated.
    const expectedSelectors = await getDelegableSelectors(body.chainId);

    // On HyperEVM (999) the primary delegatee is the sma-b smart-account
    // address. Status/delta checks must run against it — the agent EOA's
    // delegation there is a fallback only. Before the sca address is stored
    // (first-time setup) there is nothing meaningful to delta-check: the
    // updateDelegation tx will grant every in-scope selector to both addresses.
    const existingConfig = await getDelegationConfig(c.env.KV, body.vaultAddress);
    const storedScaAddress = body.chainId === 999
      ? existingConfig?.chains?.["999"]?.scaAddress
      : undefined;

    let onlySelectors: Hex[] | undefined;
    if (body.undelegatedSelectors && body.undelegatedSelectors.length > 0 &&
        body.undelegatedSelectors.length < expectedSelectors.length) {
      // Intersect with the in-scope set — a stale caller hint must never
      // re-propose selectors this chain's Authority does not map.
      const inScope = (body.undelegatedSelectors as Hex[]).filter((s) =>
        expectedSelectors.some((e) => e.toLowerCase() === s.toLowerCase()),
      );
      onlySelectors = inScope.length > 0 ? inScope : undefined;
    } else if (!body.undelegatedSelectors && !storedScaAddress) {
      // No hint from caller — check on-chain (first-time setup or caller didn't pass it)
      try {
        const agentInfo = await getAgentWalletInfo(c.env.KV, body.vaultAddress);
        if (agentInfo?.address) {
          const delegatee = getChainDelegatee(existingConfig, body.chainId, agentInfo.address as Address);
          const { undelegatedSelectors } = await checkDelegationOnChain(
            body.chainId,
            body.vaultAddress as Address,
            delegatee,
            expectedSelectors,
          );
          if (undelegatedSelectors.length > 0 && undelegatedSelectors.length < expectedSelectors.length) {
            onlySelectors = undelegatedSelectors;
          }
        }
      } catch { /* fresh setup — use all in-scope selectors */ }
    }

    const result = await prepareDelegation(
      c.env,
      body.operatorAddress as Address,
      body.vaultAddress as Address,
      body.chainId,
      onlySelectors,
    );

    const message = result.walletChanged
      ? `⚠️ Agent wallet changed: ${result.previousAgentAddress} → ${result.agentAddress}. ` +
        `Send the REVOCATION transaction first to remove the old agent, then send the new DELEGATION transaction.`
      : `Agent wallet ${result.agentAddress} ready. Send the delegation transaction to your vault to grant the agent permission to execute trades.`;

    return c.json({
      agentAddress: result.agentAddress,
      // HyperEVM (999) only: the sma-b smart-account address co-delegated on-chain
      scaAddress: result.scaAddress ?? null,
      transaction: result.transaction,
      selectors: result.selectors,
      // Wallet-change fields — present only when CDP credentials rotated
      walletChanged: result.walletChanged,
      previousAgentAddress: result.previousAgentAddress ?? null,
      revocationTransaction: result.revocationTransaction ?? null,
      message,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    console.error("[delegation/setup] Error:", err);
    return c.json({ error: sanitizeError(err instanceof Error ? err.message : "Internal error") }, 500);
  }
});

/**
 * POST /api/delegation/confirm
 *
 * Called after the operator sends the updateDelegation() tx.
 * Records the delegation state in KV so the agent can start executing.
 *
 * Body: { operatorAddress, vaultAddress, chainId, authSignature, authTimestamp,
 *         txHash, selectors? }
 */
delegation.post("/confirm", async (c) => {
  try {
    const body = await c.req.json<{
      operatorAddress: string;
      vaultAddress: string;
      chainId: number;
      authSignature: string;
      authTimestamp: number;
      txHash: string;
      selectors?: string[];
    }>();

    // Auth gate
    await verifyOperatorRequestAuth(c, {
      operatorAddress: body.operatorAddress,
      vaultAddress: body.vaultAddress,
      authSignature: body.authSignature,
      authTimestamp: body.authTimestamp,
      preferredChainId: body.chainId,
    });

    if (!body.txHash) {
      return c.json({ error: "txHash is required." }, 400);
    }

    // Get the agent wallet info
    const walletInfo = await getAgentWalletInfo(c.env.KV, body.vaultAddress);
    if (!walletInfo) {
      return c.json({ error: "No agent wallet found. Call /setup first." }, 400);
    }

    const selectors = (body.selectors?.map((s) => s as Hex)) || await getDelegableSelectors(body.chainId);

    const config = await confirmDelegation(
      c.env,
      body.operatorAddress as Address,
      body.vaultAddress as Address,
      walletInfo.address,
      body.chainId,
      selectors,
      body.txHash as Hex,
    );

    return c.json({
      delegation: config,
      activeChains: getActiveChains(config),
      message: `Delegation confirmed on chain ${body.chainId}. The agent can now execute trades on your vault.`,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    console.error("[delegation/confirm] Error:", err);
    return c.json({ error: sanitizeError(err instanceof Error ? err.message : "Internal error") }, 500);
  }
});

/**
 * POST /api/delegation/revoke
 *
 * Prepare an on-chain revocation and clear KV delegation state.
 * Returns an unsigned vault.revokeAllDelegations() tx for the operator to send.
 *
 * Body: { operatorAddress, vaultAddress, chainId?, authSignature, authTimestamp, deleteWallet? }
 */
delegation.post("/revoke", async (c) => {
  try {
    const body = await c.req.json<{
      operatorAddress: string;
      vaultAddress: string;
      chainId: number;
      authSignature: string;
      authTimestamp: number;
      deleteWallet?: boolean;
    }>();

    // Auth gate
    await verifyOperatorRequestAuth(c, {
      operatorAddress: body.operatorAddress,
      vaultAddress: body.vaultAddress,
      authSignature: body.authSignature,
      authTimestamp: body.authTimestamp,
      preferredChainId: body.chainId,
    });

    // Prepare on-chain revocation tx (calls vault.revokeAllDelegations(agentAddress))
    const revocation = await prepareRevocation(
      c.env,
      body.vaultAddress as Address,
      body.chainId,
    );

    // Clear KV delegation state
    if (body.chainId && !body.deleteWallet) {
      await revokeDelegationOnChain(c.env.KV, body.vaultAddress, body.chainId);
    } else {
      await revokeDelegation(c.env.KV, body.vaultAddress);
    }

    if (body.deleteWallet) {
      await deleteAgentWallet(c.env.KV, body.vaultAddress);
    }

    return c.json({
      transaction: revocation.transaction,
      message: body.chainId && !body.deleteWallet
        ? `Delegation revoked on chain ${body.chainId}. Send the revocation transaction to remove the on-chain delegation.`
        : "Delegation revoked on all chains. Send the revocation transaction(s) to remove the on-chain delegation.",
      walletDeleted: !!body.deleteWallet,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    console.error("[delegation/revoke] Error:", err);
    return c.json({ error: sanitizeError(err instanceof Error ? err.message : "Internal error") }, 500);
  }
});

/**
 * GET /api/delegation/status?vaultAddress=0x…&chainId=42161&verify=true&allChains=true
 *
 * Check delegation status for a vault.
 * If verify=true, also checks on-chain via getDelegatedSelectors.
 * If allChains=true, checks on-chain status for ALL supported chains and returns
 * a per-chain breakdown so the UI can show which chains need updates.
 */
delegation.get("/status", async (c) => {
  const vaultAddress = c.req.query("vaultAddress");
  const chainId = Number(c.req.query("chainId") || "0");
  const verifyOnChain = c.req.query("verify") === "true";
  const allChains = c.req.query("allChains") === "true";

  if (!vaultAddress) {
    return c.json({ error: "vaultAddress query param required" }, 400);
  }

  let config = await getDelegationConfig(c.env.KV, vaultAddress);
  const operatorAuth = c.get("operatorAuth");
  let isOwner = false;
  if (operatorAuth?.address) {
    try {
      await verifyOperatorOwnership({
        operatorAddress: operatorAuth.address,
        vaultAddress: vaultAddress as Address,
        preferredChainId: chainId || 1,
      });
      isOwner = true;
    } catch {
      // Anonymous/non-owner callers receive only public delegation state.
    }
  }

  // When verify=true OR allChains=true, sync the agent wallet address with CDP
  // to detect credential rotation early. An authenticated owner can also restore
  // the deterministic mapping in an empty Preview KV without copying production state.
  const needSync = verifyOnChain || allChains;
  let syncResult = needSync
    ? await syncAgentWallet(c.env.KV, vaultAddress, c.env)
    : await getAgentWalletInfo(c.env.KV, vaultAddress);
  if (!syncResult && isOwner && needSync) {
    syncResult = await createAgentWallet(c.env.KV, vaultAddress, c.env);
  }

  const walletInfo = syncResult
    ? { address: syncResult.address, delegatedChains: syncResult.delegatedChains }
    : null;
  const walletChanged = syncResult && "walletChanged" in syncResult ? syncResult.walletChanged : false;
  const previousAgentAddress = syncResult && "previousAddress" in syncResult
    ? (syncResult as any).previousAddress as Address | undefined
    : undefined;

  let chainDelegation = chainId ? config?.chains?.[String(chainId)] : undefined;

  // Optional on-chain verification for the requested chain.
  // On HyperEVM the check runs against the sca address (the primary delegatee),
  // not the agent EOA — see getChainDelegatee.
  let onChainStatus = null;
  if (verifyOnChain && walletInfo?.address && chainId && vaultAddress) {
    try {
      const selectors = await getDelegableSelectors(chainId);
      onChainStatus = await checkDelegationOnChain(
        chainId,
        vaultAddress as Address,
        getChainDelegatee(config, chainId, walletInfo.address as Address),
        selectors,
      );
    } catch (err) {
      console.warn("[delegation/status] On-chain check failed:", err);
    }
  }

  if (isOwner && walletInfo && onChainStatus?.delegatedSelectors.length && (!config?.enabled || !chainDelegation)) {
    await confirmDelegation(
      c.env,
      operatorAuth!.address as Address,
      vaultAddress as Address,
      walletInfo.address as Address,
      chainId,
      onChainStatus.delegatedSelectors,
      chainDelegation?.delegateTxHash || `0x${"0".repeat(64)}`,
    );
    config = await getDelegationConfig(c.env.KV, vaultAddress);
    chainDelegation = config?.chains?.[String(chainId)];
  }
  const activeChains = config ? getActiveChains(config) : [];

  // allChains=true: check EVERY supported mainnet chain in parallel
  let allChainsStatus: Record<string, {
    delegatedCount: number;
    missingCount: number;
    allDelegated: boolean;
    unavailable?: boolean;
    error?: string;
  }> | null = null;
  if (allChains && walletInfo?.address && vaultAddress) {
    const mainnetChainIds = SUPPORTED_CHAINS.map((c) => c.id);
    const results = await Promise.allSettled(
      mainnetChainIds.map(async (cid) => {
        const status = await checkDelegationOnChain(
          cid,
          vaultAddress as Address,
          getChainDelegatee(config, cid, walletInfo.address as Address),
          await getDelegableSelectors(cid),
        );
        return {
          chainId: cid,
          delegatedCount: status.delegatedSelectors.length,
          missingCount: status.undelegatedSelectors.length,
          allDelegated: status.allDelegated,
        };
      }),
    );
    allChainsStatus = {};
    for (const [index, r] of results.entries()) {
      if (r.status === "fulfilled") {
        const { chainId: cid, delegatedCount, missingCount, allDelegated } = r.value;
        allChainsStatus[String(cid)] = { delegatedCount, missingCount, allDelegated };
      } else {
        const cid = mainnetChainIds[index];
        allChainsStatus[String(cid)] = {
          delegatedCount: 0,
          missingCount: 0,
          allDelegated: false,
          unavailable: true,
          error: sanitizeError(r.reason instanceof Error ? r.reason.message : String(r.reason)),
        };
      }
    }
  }

  // Resolve per-chain sponsoredGas: chain-specific override wins; otherwise the
  // global default applies.
  const chainSponsoredGas = chainDelegation?.sponsoredGas !== undefined
    ? chainDelegation.sponsoredGas
    : (config?.sponsoredGas ?? true);

  // Per-chain sponsoredGas map (KV config only, no RPC) so the UI can render
  // one toggle per chain where delegation is active.
  const chainsSponsoredGas: Record<string, boolean> = {};
  if (config?.chains) {
    for (const [cid, cd] of Object.entries(config.chains)) {
      chainsSponsoredGas[cid] = cd.sponsoredGas ?? (config.sponsoredGas ?? true);
    }
  }

  // Check Telegram pairing status — OPERATOR-PRIVATE. This endpoint is public,
  // so telegramPaired/isOwner are only revealed when the requester is
  // authenticated (session/signature via the operatorAuth middleware) AND is
  // the owner of this vault. Everyone else (including scripts enumerating
  // vaults) sees false. The Telegram bot itself never reads this endpoint — it
  // authenticates operators through the pairing-code flow in
  // services/telegramPairing.ts.
  let telegramPaired = false;
  if (isOwner && operatorAuth?.address) {
    const tgUserId = await getTelegramUserIdByAddress(c.env.KV, operatorAuth.address);
    telegramPaired = !!tgUserId;
  }

  const delegatedChains = new Set<number>(walletInfo?.delegatedChains || []);
  if (onChainStatus && onChainStatus.delegatedSelectors.length > 0) delegatedChains.add(chainId);
  for (const [id, status] of Object.entries(allChainsStatus || {})) {
    if (status.delegatedCount > 0) delegatedChains.add(Number(id));
  }

  // HyperEVM coherence: sponsored gas is enabled but the sma-b sponsored account
  // is not set up yet. The UI surfaces a one-time 'Update' action; transactions
  // would otherwise fail at prepare time with an actionable error.
  const sponsoredSetupMissing =
    chainId === 999 &&
    chainSponsoredGas === true &&
    !!chainDelegation &&
    !chainDelegation.scaAddress;

  return c.json({
    enabled: config?.enabled || false,
    agentAddress: walletInfo?.address || null,
    activeChains,
    sponsoredGas: config?.sponsoredGas ?? true,
    chainSponsoredGas,
    chainsSponsoredGas,
    sponsoredSetupMissing,
    // Consider delegation active on-chain if at least one selector is delegated
    // (some selectors may be missing for newly-added adapters, but the vault is functional)
    isActiveOnChain: verifyOnChain
      ? (onChainStatus ? onChainStatus.delegatedSelectors.length > 0 : false)
      : undefined,
    isActiveInKV: chainId ? activeChains.includes(chainId) : undefined,
    delegatedChains: [...delegatedChains].sort((a, b) => a - b),
    onChainStatus,
    chainDelegation: chainDelegation
      ? {
          confirmedAt: chainDelegation.confirmedAt,
          delegatedSelectors: chainDelegation.delegatedSelectors,
          delegateTxHash: chainDelegation.delegateTxHash,
          sponsoredGas: chainDelegation.sponsoredGas,
          // HyperEVM: the sma-b smart-account address — the on-chain delegatee
          // the sponsored path sends from (null on other chains)
          scaAddress: chainDelegation.scaAddress ?? null,
        }
      : null,
    allChainsStatus,
    telegramPaired,
    // True only when the authenticated requester owns this vault — lets the
    // UI gate operator-only calls (settings, exec-mode) without firing
    // requests that would 403.
    isOwner,
    // Wallet change fields — non-null only when CDP credential rotation detected
    walletChanged: walletChanged || false,
    previousAgentAddress: previousAgentAddress ?? null,
  });
});

delegation.delete("/operation/:id", async (c) => {
  try {
    const auth = c.get("operatorAuth");
    if (!auth) return c.json({ error: "Authentication required" }, 401);
    const vaultAddress = c.req.query("vaultAddress");
    if (!vaultAddress) return c.json({ error: "vaultAddress query param required" }, 400);
    const chainId = Number(c.req.query("chainId") || "1");
    await verifyOperatorOwnership({
      operatorAddress: auth.address,
      vaultAddress,
      preferredChainId: chainId,
    });
    await cancelPendingOperation(c.env, c.req.param("id"));
    return c.json({ ok: true });
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    console.error("[delegation/operation] Cancellation error:", err);
    return c.json({ error: sanitizeError(err instanceof Error ? err.message : "Internal error") }, 500);
  }
});

/**
 * POST /api/delegation/execute
 *
 * Executes a server-stored operation that was prepared and reviewed through the
 * normal tool safety stack. Arbitrary caller-supplied calldata is not accepted:
 * it carries no trustworthy quote for Swap Shield validation.
 *
 * Body: { operatorAddress, vaultAddress, chainId, authSignature, authTimestamp, operationId }
 */
delegation.post("/execute", async (c) => {
  let body: {
    operatorAddress: string;
    vaultAddress: string;
    chainId: number;
    authSignature: string;
    authTimestamp: number;
    operationId: string;
  } | undefined;

  try {
    body = await c.req.json<typeof body>();
    if (!body?.operationId) {
      return c.json({
        error: "operationId is required. Prepare the transaction through chat or the tools endpoint first.",
        code: "OPERATION_REQUIRED",
      }, 400);
    }

    await verifyOperatorRequestAuth(c, {
      operatorAddress: body.operatorAddress,
      vaultAddress: body.vaultAddress,
      authSignature: body.authSignature,
      authTimestamp: body.authTimestamp,
      preferredChainId: body.chainId,
    });

    const requestEnv: Env = { ...c.env, requestCache: new Map() };
    const outcomes = await executeStoredSimulation(
      requestEnv,
      body.operationId,
      body.vaultAddress,
      body.operatorAddress,
      requestEnv.requestCache,
    );
    const results = outcomes.filter(o => o.result).map(o => o.result!);
    const reply = formatOutcomesMarkdown(outcomes);
    return c.json({
      reply,
      message: reply,
      executionResult: results.length === 1 ? results[0] : undefined,
      executionResults: results.length > 1 ? results : undefined,
      fallbackToManual: outcomes.some(o => o.fallbackToManual) || undefined,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    if (err instanceof ExecutionError) {
      const status = err.code === "OPERATION_NOT_FOUND" ? 400 : 500;
      return c.json({
        error: sanitizeError(err.message),
        code: err.code,
        fallbackToManual: err.fallbackToManual || undefined,
      }, status);
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`[delegation/execute] UNHANDLED ERROR: ${errMsg}`);
    return c.json({ error: sanitizeError(errMsg), code: "UNEXPECTED_ERROR" }, 500);
  }
});

/**
 * GET /api/delegation/balance?vaultAddress=0x…&chainId=42161
 *
 * Check if the agent wallet has enough ETH for gas.
 */
delegation.get("/balance", async (c) => {
  const vaultAddress = c.req.query("vaultAddress");
  const chainId = Number(c.req.query("chainId") || "1");

  if (!vaultAddress) {
    return c.json({ error: "vaultAddress query param required" }, 400);
  }

  try {
    const result = await checkAgentBalance(c.env, vaultAddress, chainId);
    return c.json({
      agentAddress: result.address,
      balance: result.balance.toString(),
      balanceEth: Number(result.balance) / 1e18,
      sufficient: result.sufficient,
      chainId,
    });
  } catch (err) {
    if (err instanceof ExecutionError && err.code === "AGENT_WALLET_NOT_FOUND") {
      return c.json({ error: "No agent wallet exists for this vault. Set up delegation first." }, 404);
    }
    console.error("[delegation/balance] Error:", err);
    return c.json({ error: sanitizeError(err instanceof Error ? err.message : "Internal error") }, 500);
  }
});

/**
 * GET /api/delegation/tx-status?hash=0x…&chainId=8453
 *
 * Check the status of a pending agent transaction.
 * Never returns the internal bundler callId; only EVM transaction hashes are
 * exposed to clients.
 */
delegation.get("/tx-status", async (c) => {
  const hash = c.req.query("hash");
  const chainId = Number(c.req.query("chainId") || "1");

  if (!hash) {
    return c.json({ error: "hash query param required" }, 400);
  }

  try {
    const result = await checkPendingTxStatus(c.env, hash, chainId);

    if (!result) {
      return c.json({ status: "pending", hash: hash.toLowerCase(), chainId });
    }

    return c.json({
      status: result.confirmed ? "confirmed" : result.reverted ? "failed" : "pending",
      txHash: result.txHash,
      chainId: result.chainId,
      confirmed: result.confirmed,
      reverted: result.reverted,
      blockNumber: result.blockNumber,
      explorerUrl: result.explorerUrl,
      gasUsed: result.gasUsed,
      effectiveGasPrice: result.effectiveGasPrice,
      gasCostEth: result.gasCostEth,
      sponsored: result.sponsored,
      resubmitAttempts: result.resubmitAttempts,
    });
  } catch (err) {
    console.error("[delegation/tx-status] Error:", err);
    return c.json({ error: sanitizeError(err instanceof Error ? err.message : "Internal error") }, 500);
  }
});

/**
 * POST /api/delegation/settings
 *
 * Update delegation settings (e.g. sponsoredGas toggle).
 *
 * Body: { operatorAddress, vaultAddress, sponsoredGas, authSignature, authTimestamp }
 */
delegation.post("/settings", async (c) => {
  try {
    const body = await c.req.json<{
      operatorAddress: string;
      vaultAddress: string;
      chainId?: number;
      sponsoredGas?: boolean;
      authSignature: string;
      authTimestamp: number;
    }>();

    await verifyOperatorRequestAuth(c, {
      operatorAddress: body.operatorAddress,
      vaultAddress: body.vaultAddress,
      authSignature: body.authSignature,
      authTimestamp: body.authTimestamp,
      preferredChainId: 1, // Auth is chain-independent
    });

    const config = await getDelegationConfig(c.env.KV, body.vaultAddress);
    if (!config) {
      return c.json({ error: "No delegation config found. Set up delegation first." }, 404);
    }

    if (body.chainId !== undefined && body.sponsoredGas !== undefined) {
      // Per-chain setting
      const chainKey = String(body.chainId);
      if (!config.chains[chainKey]) {
        config.chains[chainKey] = { confirmedAt: Date.now(), delegatedSelectors: [] };
      }
      config.chains[chainKey].sponsoredGas = body.sponsoredGas;
    } else if (body.sponsoredGas !== undefined) {
      // Global fallback setting
      config.sponsoredGas = body.sponsoredGas;
    }

    await saveDelegationConfig(c.env.KV, config);

    return c.json({ ok: true, sponsoredGas: config.sponsoredGas });
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    console.error("[delegation/settings] Error:", err);
    return c.json({ error: sanitizeError(err instanceof Error ? err.message : "Internal error") }, 500);
  }
});

/**
 * POST /api/delegation/telegram-reset
 *
 * Reset Telegram pairing and conversation state for the authenticated operator.
 * Equivalent to the /reset command in the Telegram bot.
 *
 * Body: { operatorAddress, vaultAddress, authSignature, authTimestamp }
 */
delegation.post("/telegram-reset", async (c) => {
  try {
    const body = await c.req.json<{
      operatorAddress: string;
      vaultAddress: string;
      authSignature: string;
      authTimestamp: number;
    }>();

    await verifyOperatorRequestAuth(c, {
      operatorAddress: body.operatorAddress,
      vaultAddress: body.vaultAddress,
      authSignature: body.authSignature,
      authTimestamp: body.authTimestamp,
      preferredChainId: 1,
    });

    const addr = body.operatorAddress.toLowerCase();
    const userId = await getTelegramUserIdByAddress(c.env.KV, addr);
    if (!userId) {
      return c.json({ ok: true, message: "No Telegram pairing found for this address." });
    }

    if (c.env.RIGOBLOCK_AGENT) {
      const agent = await getAgentByName(c.env.RIGOBLOCK_AGENT, TELEGRAM_AGENT_NAME);
      await agent.resetTelegramThread(userId);
    }

    const user = await getTelegramUser(c.env.KV, userId);
    const keysToDelete: string[] = [
      `tg-user:${userId}`,
      `tg-conv:${userId}`,
      `tg-model:${userId}`,
    ];
    // Delete any message-bound or legacy pending-transaction keys
    const pendingTxPrefix = `tg-pending-tx:${userId}:`;
    const pendingList = await c.env.KV.list({ prefix: pendingTxPrefix });
    for (const key of pendingList.keys) {
      keysToDelete.push(key.name);
    }
    keysToDelete.push(`tg-pending-tx:${userId}`);

    if (user) {
      const operators = new Set(
        user.vaults
          .map((v: { operatorAddress?: string }) => v.operatorAddress?.toLowerCase())
          .filter(Boolean),
      );
      if (user.operatorAddress) {
        operators.add(user.operatorAddress.toLowerCase());
      }
      for (const op of operators) {
        keysToDelete.push(`tg-addr:${op}`);
        keysToDelete.push(`operator-pref:${op}:exec-mode`);
      }
    }

    await Promise.all(keysToDelete.map(k => c.env.KV.delete(k)));

    return c.json({ ok: true, message: "Telegram pairing and conversation state reset." });
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401 | 403);
    }
    console.error("[delegation/telegram-reset] Error:", err);
    return c.json({ error: sanitizeError(err instanceof Error ? err.message : "Internal error") }, 500);
  }
});

export { delegation };
