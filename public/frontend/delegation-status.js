/**
 * Delegation status module — sync mode, refresh status, update UI/hint.
 */

import {
  connectedAddress, authSignature, authTimestamp,
  executionMode, setExecutionMode,
  autoExecuteMode, setAutoExecuteMode,
  delegationState, setDelegationState,
  vaultInput, CHAIN_NAMES, escapeHtml, apiHeaders,
  currentChainId, MAINNET_CHAINS_LIST, copyToClipboard,
} from "./state.js";

import { fetchDelegationStatus, fetchAgentBalance } from "./api.js";
import { ensureOperatorSession } from "./session.js";

/* ================================================================
   Execution Mode — auto-detected from delegation status
   ================================================================ */

/**
 * Decide the execution mode from a delegation status object — pure function,
 * exported for unit tests.
 *
 * Delegated mode must depend on whether delegation is active on ANY chain,
 * never on the wallet's currently selected chain: the frontend sends this mode
 * with the chat request BEFORE the tool's target chain is known, and the
 * backend re-checks delegation per transaction chain anyway
 * (prepareTransaction → getChainDelegation on draft.chainId). If we forced
 * 'manual' here whenever the wallet's current chain lacks delegation, tool
 * calls targeting a delegated chain would come back operator-signed and pop
 * MetaMask — the exact bug this guards against. When the tx chain turns out
 * NOT to be delegated, the backend still falls back to operator signing for
 * that transaction, and the tx modal auto-switches the wallet to the tx chain.
 *
 * Regression this guards: HyperEVM selected in MetaMask, on-chain delegation
 * only on Arbitrum, no KV config → mode flipped to 'manual' → MetaMask popup.
 *
 * @param {object|null} state delegation status from GET /api/delegation/status
 * @returns {'delegated'|'manual'}
 */
export function computeExecutionMode(state) {
  if (!state || state.walletChanged) return 'manual';
  if (state.isActiveOnChain === true) return 'delegated';
  if (Array.isArray(state.activeChains) && state.activeChains.length > 0) return 'delegated';
  // delegatedChains = chains with on-chain delegation (AgentWalletInfo), regardless
  // of the chain the status was queried for.
  if (Array.isArray(state.delegatedChains) && state.delegatedChains.length > 0) return 'delegated';
  return 'manual';
}

/** Auto-detect execution mode from the cached delegation state. */
export function syncExecutionMode() {
  setExecutionMode(computeExecutionMode(delegationState));
}

/* ================================================================
   Delegation Status & Management
   ================================================================ */

/**
 * Fetch on-chain delegation status for ALL supported chains.
 * Caches the result in delegationState.allChainsStatus for the modal.
 */
export async function fetchAllDelegationStatuses(vault) {
  try {
    const res = await fetch(`/api/delegation/status?vaultAddress=${vault}&allChains=true`, { headers: apiHeaders() });
    if (!res.ok) return null;
    const data = await res.json();
    // Merge allChainsStatus into the existing delegationState
    if (delegationState && data.allChainsStatus) {
      delegationState.allChainsStatus = data.allChainsStatus;
    }
    return data.allChainsStatus;
  } catch (err) {
    console.warn('[Delegation] Failed to fetch all-chain status:', err);
    return null;
  }
}

const statusRequests = new Map();

export function refreshDelegationStatus() {
  const vault = vaultInput.value.trim();
  if (!vault || vault.length !== 42) {
    updateDelegationUI(null);
    return;
  }
  const key = `${vault.toLowerCase()}:${currentChainId}`;
  if (statusRequests.has(key)) return statusRequests.get(key);
  const request = performRefreshDelegationStatus(vault).finally(() => statusRequests.delete(key));
  statusRequests.set(key, request);
  return request;
}

async function performRefreshDelegationStatus(vault) {
  try {
    if (connectedAddress) await ensureOperatorSession();
    const res = await fetch(`/api/delegation/status?vaultAddress=${vault}&chainId=${currentChainId}&verify=true&allChains=true`, { headers: apiHeaders() });
    if (!res.ok) throw new Error('Failed to fetch');
    const statusJson = await res.json();
    ownershipByVault.set(ownershipKey(vault, currentChainId), statusJson.isOwner === true);
    setDelegationState(statusJson);

    // Auto-heal: if on-chain delegation is active but KV doesn't have this chain,
    // sync KV by calling the confirm endpoint (handles chat-based delegation setup)
    if (delegationState.isActiveOnChain && !delegationState.isActiveInKV &&
        delegationState.agentAddress && connectedAddress && authSignature && authTimestamp) {
      try {
        const confirmRes = await fetch('/api/delegation/confirm', {
          method: 'POST',
          headers: apiHeaders(),
          body: JSON.stringify({
            operatorAddress: connectedAddress,
            vaultAddress: vault,
            chainId: currentChainId,
            authSignature,
            authTimestamp,
            txHash: '0x' + '0'.repeat(64), // placeholder — on-chain state is proof enough
          }),
        });
        if (confirmRes.ok) {
          // Re-fetch with updated KV
          const res2 = await fetch(`/api/delegation/status?vaultAddress=${vault}&chainId=${currentChainId}&verify=true&allChains=true`, { headers: apiHeaders() });
          if (res2.ok) setDelegationState(await res2.json());
        }
      } catch { /* best-effort sync */ }
    }

    updateDelegationUI(delegationState);
    syncExecutionMode();

    // Also fetch balance if delegation is active on current chain
    const isActive = delegationState.isActiveOnChain != null
      ? delegationState.isActiveOnChain
      : (delegationState.isActiveInKV || false);
    if (connectedAddress && delegationState.agentAddress && isActive) {
      fetchAgentBalance(vault, currentChainId).catch(() => null);
    }
  } catch {
    updateDelegationUI(delegationState);
    const badge = document.getElementById('delegation-status-badge');
    const statusText = document.getElementById('delegation-status-text');
    const setupBtn = document.getElementById('delegation-setup-btn');
    badge.className = 'delegation-status stale';
    statusText.textContent = 'Status unavailable';
    setupBtn.style.display = '';
    setupBtn.textContent = 'Retry';
    setupBtn.onclick = () => refreshDelegationStatus();
  }
}

export function updateDelegationHint(state) {
  const hint = document.getElementById('delegation-hint');
  const hintText = document.getElementById('delegation-hint-text');
  const hintBtn = document.getElementById('delegation-hint-btn');
  if (!hint) return;

  const vault = vaultInput.value.trim();
  if (!vault || vault.length !== 42 || !connectedAddress) {
    hint.style.display = 'none';
    return;
  }

  if (!state || (!state.agentAddress && !state.isActiveOnChain)) {
    // No delegation at all
    hint.className = '';
    hint.style.display = 'flex';
    hintText.innerHTML = '<strong>Agent execution off</strong> — Enable to trade without signing every transaction';
    hintBtn.textContent = 'Enable';
    hintBtn.onclick = window.openDelegationSetup;
  } else {
    const isActive = state.isActiveOnChain != null ? state.isActiveOnChain : (state.isActiveInKV || false);
    if (isActive) {
      // Delegation active on current chain — hide hint
      hint.style.display = 'none';
    } else {
      // Agent exists but not on this chain
      hint.className = 'active-other-chain';
      hint.style.display = 'flex';
      hintText.innerHTML = '<strong>Agent not enabled on this chain</strong> — Delegate for the best experience';
      hintBtn.textContent = 'Delegate';
      hintBtn.onclick = () => window.openDelegationSetup(currentChainId);
    }
  }
}

export function updateDelegationUI(state) {
  updateDelegationHint(state);
  const badge = document.getElementById('delegation-status-badge');
  const statusText = document.getElementById('delegation-status-text');
  const setupBtn = document.getElementById('delegation-setup-btn');
  const revokeBtn = document.getElementById('delegation-revoke-btn');
  const telegramBtn = document.getElementById('telegram-pair-btn');
  const telegramResetBtn = document.getElementById('telegram-reset-btn');
  const telegramSection = document.getElementById('telegram-section');
  const telegramBadge = document.getElementById('telegram-status-badge');
  const telegramStatusText = document.getElementById('telegram-status-text');
  const agentAddr = document.getElementById('agent-addr');
  const balanceEl = document.getElementById('agent-balance-display');
  const sponsorToggles = document.getElementById('sponsor-toggles');

  const anyDelegated = state && state.agentAddress && (state.delegatedChains || []).length > 0;

  if (!state || (!state.enabled && !state.isActiveOnChain && !anyDelegated)) {
    // Completely not set up — no agent wallet at all
    const checking = !!vaultInput.value.trim() && !state;
    badge.className = 'delegation-status inactive';
    statusText.textContent = checking ? 'Checking…' : 'Not set up';
    setupBtn.style.display = '';
    setupBtn.textContent = checking ? 'Refresh' : 'Set Up Delegation';
    setupBtn.title = '';
    setupBtn.onclick = checking ? () => refreshDelegationStatus() : () => window.openDelegationSetup();
    revokeBtn.style.display = 'none';
    if (telegramSection) telegramSection.style.display = 'none';
    if (telegramBtn) telegramBtn.style.display = 'none';
    if (telegramResetBtn) telegramResetBtn.style.display = 'none';
    const chatModeInactive = document.getElementById('chat-mode-bar');
    if (chatModeInactive) chatModeInactive.style.display = 'none';
    agentAddr.style.display = 'none';
    balanceEl.style.display = 'none';
    if (sponsorToggles) sponsorToggles.style.display = 'none';

  } else {
    // Use on-chain status if available, fall back to KV status
    const isOnChain = state.isActiveOnChain != null ? state.isActiveOnChain : (state.isActiveInKV || false);

    let missingCount = 0;
    if (isOnChain) {
      const onChain = state.onChainStatus;
      missingCount = onChain?.undelegatedSelectors?.length || 0;
      if (missingCount > 0) {
        badge.className = 'delegation-status stale';
        statusText.textContent = `Active (${missingCount} selector${missingCount > 1 ? 's' : ''} missing)`;
      } else {
        badge.className = 'delegation-status active';
        statusText.textContent = 'Active';
      }
    } else {
      // Agent exists, active on other chains but not this one — chips show per-chain detail
      badge.className = 'delegation-status active';
      statusText.textContent = 'Active';
    }

    // Compute total missing selectors across ALL chains (if allChainsStatus is available)
    let totalMissingAcrossAllChains = missingCount;
    let anyChainNeedsSetup = !isOnChain;
    if (state.allChainsStatus) {
      for (const cid of Object.keys(state.allChainsStatus)) {
        const cs = state.allChainsStatus[cid];
        if (cs.missingCount > 0) {
          anyChainNeedsSetup = true;
          totalMissingAcrossAllChains += cs.missingCount;
        }
      }
    }

    // Setup button: shown when current chain needs setup OR any chain has missing selectors.
    // If we haven't fetched allChainsStatus yet, always show the button so the user can
    // open the modal and check other chains.
    if (!isOnChain) {
      setupBtn.style.display = '';
      setupBtn.textContent = 'Delegate';
      setupBtn.title = 'Set up delegation on this chain';
      setupBtn.onclick = () => window.openDelegationSetup(currentChainId);
    } else if (state.sponsoredSetupMissing) {
      // HyperEVM: sponsored gas is on but the sponsored agent account is not
      // delegated yet — one Update transaction fixes it (and unblocks prepare).
      setupBtn.style.display = '';
      setupBtn.textContent = 'Update (gas sponsorship)';
      setupBtn.title = 'Sponsored gas on HyperEVM needs a one-time delegation update to the sponsored agent account';
      setupBtn.onclick = () => window.openDelegationSetup(currentChainId);
    } else if (anyChainNeedsSetup || !state.allChainsStatus) {
      setupBtn.style.display = '';
      // If current chain is complete but others need updates (or status unknown), show generic label
      const label = missingCount > 0 ? `Update (${missingCount} new)` : 'Update Delegation';
      setupBtn.textContent = label;
      setupBtn.title = missingCount > 0
        ? `${missingCount} new function selector${missingCount > 1 ? 's are' : ' is'} available`
        : 'Check and update delegation across chains';
      setupBtn.onclick = () => window.openDelegationSetup(currentChainId);
    } else {
      setupBtn.style.display = 'none';
    }

    // Revoke button: visible whenever any chain has delegation
    revokeBtn.style.display = anyDelegated ? '' : 'none';
    revokeBtn.textContent = 'Revoke';
    revokeBtn.onclick = () => window.openRevokeModal();
    // Telegram is available on every supported network for an authenticated vault owner.
    if (telegramSection) {
      telegramSection.style.display = state.isOwner ? '' : 'none';
    }
    if (telegramBadge && telegramStatusText) {
      if (state.telegramPaired) {
        telegramBadge.className = 'delegation-status active';
        telegramStatusText.textContent = 'Linked';
      } else {
        telegramBadge.className = 'delegation-status inactive';
        telegramStatusText.textContent = 'Not linked';
      }
    }
    if (telegramBtn) {
      telegramBtn.style.display = (state.isOwner && !state.telegramPaired) ? '' : 'none';
    }
    if (telegramResetBtn) {
      telegramResetBtn.style.display = (state.isOwner && state.telegramPaired) ? '' : 'none';
    }

    // Execution mode toggle — visible in chat input when delegation is active
    const chatModeBar = document.getElementById('chat-mode-bar');
    if (chatModeBar) {
      chatModeBar.style.display = isOnChain ? 'flex' : 'none';
    }

    // Balance is chain-specific — only meaningful when active on current chain
    if (!isOnChain) {
      balanceEl.style.display = 'none';
    }

    // Gas sponsoring — one row: "Sponsored" label, chain selector, toggle.
    // Per-chain values come from the backend chainsSponsoredGas map; fall back
    // to the legacy chainSponsoredGas (current chain only) / sponsoredGas (global).
    if (sponsorToggles) {
      const activeSet = new Set(state.delegatedChains || state.activeChains || []);
      if (isOnChain) activeSet.add(currentChainId);
      const chains = MAINNET_CHAINS_LIST.filter(c => activeSet.has(c.id));
      const select = document.getElementById('sponsor-chain-select');
      const toggle = document.getElementById('sponsor-chain-toggle');
      if (chains.length > 0 && select && toggle) {
        const prev = Number(select.value) || 0;
        select.innerHTML = chains.map(c =>
          `<option value="${c.id}">${c.name}</option>`).join('');
        select.value = String(chains.some(c => c.id === prev) ? prev : chains[0].id);
        const updateToggle = () => {
          const cid = Number(select.value);
          toggle.checked = state.chainsSponsoredGas?.[String(cid)]
            ?? (cid === currentChainId ? state.chainSponsoredGas : undefined)
            ?? (state.sponsoredGas !== false);
        };
        updateToggle();
        select.onchange = updateToggle;
        toggle.onchange = () => toggleSponsoredGas(toggle.checked, Number(select.value));
        sponsorToggles.style.display = 'flex';
      } else {
        sponsorToggles.style.display = 'none';
      }
    }

    if (state.agentAddress) {
      const addr = state.agentAddress;
      const sca = state.chainDelegation?.scaAddress;
      const short = addr.slice(0, 6) + '...' + addr.slice(-4);
      agentAddr.textContent = sca
        ? `Agent: ${short} · HyperEVM account: ${sca.slice(0, 6)}...${sca.slice(-4)}`
        : `Agent: ${short}`;
      agentAddr.title = sca
        ? `${addr} (signer) — HyperEVM sponsored account: ${sca}`
        : `${addr} — click to copy`;
      agentAddr.dataset.address = addr;
      agentAddr.onclick = () => copyToClipboard(addr);
      agentAddr.style.display = '';
    }

    // Wallet-change warning — shown when CDP credential rotation is detected.
    // The old delegation is now useless; the operator must re-delegate.
    const existingWarn = document.getElementById('wallet-changed-warn');
    if (state.walletChanged) {
      const prev = state.previousAgentAddress
        ? state.previousAgentAddress.slice(0, 6) + '…' + state.previousAgentAddress.slice(-4)
        : 'previous address';
      const msg = `⚠️ Agent wallet changed (${prev} → ${state.agentAddress?.slice(0,6)}…). ` +
        `The old on-chain delegation is now invalid. Click "Set Up Delegation" to re-delegate to the new agent wallet.`;
      if (existingWarn) {
        existingWarn.textContent = msg;
      } else {
        const warn = document.createElement('div');
        warn.id = 'wallet-changed-warn';
        warn.style.cssText = 'margin-top:10px;padding:10px 14px;background:rgba(255,170,0,0.12);border:1px solid var(--warn);border-radius:8px;font-size:13px;color:var(--warn);line-height:1.5;';
        warn.textContent = msg;
        badge.parentElement.appendChild(warn);
      }
      // Force status badge to stale so operator knows action is required
      badge.className = 'delegation-status stale';
      statusText.textContent = 'Re-delegation required';
      setupBtn.style.display = '';
      setupBtn.textContent = 'Re-delegate to New Agent';
    } else if (existingWarn) {
      existingWarn.remove();
    }
  }

  // Per-chain delegation chips — show which chains are active
  const chipsEl = document.getElementById('delegation-chain-chips');
  if (chipsEl) {
    if (state && state.agentAddress) {
      // Build a set of chains known to be active from delegatedChains (KV)
      const activeChainSet = new Set(state.delegatedChains || []);
      // Apply on-chain verified status for current chain
      if (state.isActiveOnChain !== undefined) {
        if (state.isActiveOnChain) activeChainSet.add(currentChainId);
        else activeChainSet.delete(currentChainId);
      }
      for (const [cid, chainStatus] of Object.entries(state.allChainsStatus || {})) {
        const id = Number(cid);
        if (chainStatus.delegatedCount > 0) activeChainSet.add(id);
        else if (!chainStatus.unavailable) activeChainSet.delete(id);
      }
      chipsEl.innerHTML = MAINNET_CHAINS_LIST.map(function(c) {
        const chainStatus = state.allChainsStatus?.[String(c.id)];
        const isActive = activeChainSet.has(c.id);
        const unavailable = chainStatus?.unavailable === true;
        const title = unavailable ? ` title="${escapeHtml(chainStatus.error || 'RPC check failed')}"` : '';
        return '<span class="chain-chip' + (isActive ? ' active' : '') + (unavailable ? ' unavailable' : '') + '"' + title + '>' +
          '<span class="cc-dot"></span>' + c.name + (unavailable ? ' (unknown)' : '') + '</span>';
      }).join('');
      chipsEl.style.display = '';
    } else {
      chipsEl.style.display = 'none';
    }
  }

  // Load execution mode preference for this vault
  loadExecMode();
}

export async function toggleSponsoredGas(checked, chainId = currentChainId) {
  const vault = vaultInput.value.trim();
  if (!vault || !connectedAddress) return;
  try {
    const res = await fetch('/api/delegation/settings', {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        operatorAddress: connectedAddress,
        vaultAddress: vault,
        chainId,
        sponsoredGas: checked,
        authSignature,
        authTimestamp,
      }),
    });
    if (!res.ok) throw new Error('Failed to update');
    // Update cached state
    if (delegationState) {
      delegationState.chainsSponsoredGas = delegationState.chainsSponsoredGas || {};
      delegationState.chainsSponsoredGas[String(chainId)] = checked;
      if (chainId === currentChainId) delegationState.chainSponsoredGas = checked;
    }
    const chainName = CHAIN_NAMES[chainId] || chainId;
    window.appendMessage('system', checked
      ? `Gas sponsoring enabled on ${chainName} — no agent funding needed.`
      : `Gas sponsoring disabled on ${chainName} — agent will pay gas from its own native-token balance.`);
  } catch (err) {
    window.appendMessage('system', `Failed to update gas setting: ${err.message}`);
    const sel = document.getElementById('sponsor-chain-select');
    const cb = document.getElementById('sponsor-chain-toggle');
    if (cb && sel && Number(sel.value) === chainId) cb.checked = !checked; // revert
  }
}

// Execution mode: autonomous (auto-execute) vs confirm (require button click)
// Stored in KV per operator and shared with Telegram.
export async function toggleExecMode(checked) {
  const vault = vaultInput.value.trim();
  if (!vault || !connectedAddress || !authSignature) return;
  // Same precondition as loadExecMode: never fire a doomed operator-only call.
  if (Date.now() - Number(authTimestamp) > 24 * 60 * 60 * 1000) return;
  if (ownershipByVault.get(ownershipKey(vault, currentChainId)) === false) return;
  const mode = checked ? 'autonomous' : 'confirm';
  try {
    const res = await fetch('/api/settings/exec-mode', {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        operatorAddress: connectedAddress,
        vaultAddress: vault,
        chainId: currentChainId,
        authSignature,
        authTimestamp,
        mode,
      }),
    });
    if (!res.ok) throw new Error('Failed to save');
    setAutoExecuteMode(mode);
    updateExecModeLabel(mode);
    window.appendMessage('system', checked
      ? 'Switched to autonomous mode — trades execute immediately.'
      : 'Switched to confirm mode — you\'ll review each trade before execution.');
  } catch (err) {
    console.warn('[Delegation] Failed to update exec mode:', err);
    window.appendMessage('system', `Failed to update execution mode: ${err.message}`);
    updateExecModeLabel(autoExecuteMode);
  }
}

// Ownership precondition: the delegation status response tells us whether the
// authenticated operator owns this vault on this chain. Operator-only settings
// calls (exec-mode, slippage, …) are gated on it so we never fire requests
// that would 403 ("not the owner") — the console stays clean.
const ownershipByVault = new Map();
function ownershipKey(vault, chainId) {
  return `${String(vault).toLowerCase()}:${chainId}`;
}

export async function loadExecMode() {
  const vault = vaultInput.value.trim();
  if (!vault || !connectedAddress || !authSignature) {
    updateExecModeLabel('confirm');
    return;
  }
  // Never fire with an expired signature (>24h) — the server would 401 and
  // the chat flow's re-sign handles renewal on the next message.
  if (Date.now() - Number(authTimestamp) > 24 * 60 * 60 * 1000) {
    updateExecModeLabel('confirm');
    return;
  }
  // Never call operator-only settings for a vault we know the operator does
  // not own (e.g. wiped by a devnet reset) — that would 403 by design.
  if (ownershipByVault.get(ownershipKey(vault, currentChainId)) === false) {
    updateExecModeLabel('confirm');
    return;
  }
  try {
    const params = new URLSearchParams({
      operatorAddress: connectedAddress,
      vaultAddress: vault,
      chainId: String(currentChainId),
      authSignature,
      authTimestamp: String(authTimestamp),
    });
    const res = await fetch(`/api/settings/exec-mode?${params.toString()}`, { headers: apiHeaders() });
    if (res.status === 403) {
      // Ownership rejected — remember it so we don't keep firing doomed calls.
      const data = await res.json().catch(() => null);
      if (data?.error?.includes('not the owner')) {
        ownershipByVault.set(ownershipKey(vault, currentChainId), false);
      }
      updateExecModeLabel('confirm');
      return;
    }
    if (!res.ok) throw new Error('Failed to load');
    ownershipByVault.set(ownershipKey(vault, currentChainId), true);
    const { mode } = await res.json();
    setAutoExecuteMode(mode === 'autonomous' ? 'autonomous' : 'confirm');
    updateExecModeLabel(autoExecuteMode);
  } catch (err) {
    console.warn('[Delegation] Failed to load exec mode:', err);
    updateExecModeLabel('confirm');
  }
}

function updateExecModeLabel(mode) {
  const cb = document.getElementById('chat-mode-checkbox');
  const label = document.getElementById('chat-mode-label');
  if (cb) cb.checked = mode === 'autonomous';
  if (label) label.textContent = mode === 'autonomous' ? '⚡ Autonomous' : '🔔 Confirm trades';
}
