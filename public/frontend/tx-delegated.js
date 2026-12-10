/**
 * Delegated execution module — in-chat confirmation cards for agent-signed txs.
 */

import {
  connectedAddress,
  authSignature, authTimestamp,
  currentChainId, vaultInput, chatEl,
  CHAIN_NAMES, escapeHtml, apiHeaders,
  captureSessionToken,
} from "./state.js";

import { appendMessage } from "./chat-ui.js";

import { fetchAgentBalance } from "./api.js";
import { fetchWithPayment } from "./x402.js";

import { showTxReceiptCard, showManualTxCard, pollPendingTx, formatTxMetrics } from "./tx-receipt.js";

function recordExecutionReply(reply) {
  if (reply) appendMessage('assistant', reply);
}

async function executeStoredOperation(operationId, chainId) {
  if (!operationId) {
    throw new Error("This confirmation is missing its stored operation. Please request a fresh quote.");
  }

  const res = await fetchWithPayment("/api/delegation/execute", {
    method: "POST",
    headers: apiHeaders(),
    body: JSON.stringify({
      operationId,
      vaultAddress: vaultInput.value.trim(),
      chainId: chainId || currentChainId,
      operatorAddress: connectedAddress,
      authSignature,
      authTimestamp,
      executionMode: "delegated",
    }),
  });
  captureSessionToken(res);

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || `HTTP ${res.status}`);
    error.code = data.code;
    error.fallbackToManual = data.fallbackToManual;
    throw error;
  }
  return data;
}

function showDelegatedConfirmation(tx, note, operationId) {
  const meta = tx.swapMeta;

  let tradeHtml;
  if (meta) {
    tradeHtml = `
      <div class="trade-pair">
        <span class="trade-amount sell">${escapeHtml(meta.sellAmount)} ${escapeHtml(meta.sellToken)}</span>
        <span class="trade-arrow">→</span>
        <span class="trade-amount buy">~${escapeHtml(meta.buyAmount)} ${escapeHtml(meta.buyToken)}</span>
      </div>
      <div class="trade-meta">${meta.price ? escapeHtml(meta.price) + ' · ' : ''}${escapeHtml(meta.dex || 'Agent')} · ${CHAIN_NAMES[tx.chainId] || tx.chainId}</div>
    `;
  } else {
    tradeHtml = `<div class="trade-meta">${escapeHtml(tx.description || 'Execute transaction')} · ${CHAIN_NAMES[tx.chainId] || tx.chainId}</div>`;
  }

  const metricsHtml = formatTxMetrics(tx);
  const noteHtml = note ? `<div class="tx-fallback-note">${escapeHtml(note)}</div>` : '';

  const div = document.createElement('div');
  div.className = 'msg assistant compact';
  div.innerHTML = `
    <div class="delegated-confirm">
      ${tradeHtml}
      ${metricsHtml}
      ${noteHtml}
      <div class="confirm-actions">
        <button class="btn-agent-exec approve" onclick="confirmDelegatedExecution(this)">Execute</button>
        <button class="btn-agent-exec reject" onclick="rejectDelegatedExecution(this)">Cancel</button>
      </div>
      <div class="exec-status"></div>
    </div>
  `;

  div._pendingTx = tx;
  div._operationId = operationId;
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
  return div;
}

async function confirmDelegatedExecution(btn) {
  const container = btn.closest('.delegated-confirm');
  const msgEl = btn.closest('.msg');
  const tx = msgEl._pendingTx;
  const operationId = msgEl._operationId;
  if (!tx) return;

  const statusEl = container.querySelector('.exec-status');
  const buttons = container.querySelectorAll('.btn-agent-exec');
  buttons.forEach(b => b.disabled = true);
  btn.textContent = 'Executing…';
  statusEl.style.color = 'var(--accent)';
  statusEl.innerHTML = '<span style="display:inline-flex;align-items:center;gap:6px;"><span class="spinner"></span> Broadcasting…</span>';

  try {
    const data = await executeStoredOperation(operationId, tx.chainId);
    const r = data.executionResult;
    if (!r && data.fallbackToManual) {
      buttons.forEach(b => b.style.display = 'none');
      statusEl.style.color = 'var(--warning, orange)';
      statusEl.textContent = 'Agent execution failed. Sign the same displayed transaction with your wallet.';
      showManualTxCard(tx);
      recordExecutionReply(data.reply);
      return;
    }
    if (!r || data.executionResults?.length) {
      throw new Error(data.reply || 'The stored operation returned an unexpected transaction count.');
    }

    buttons.forEach(b => b.style.display = 'none');
    const hash = r.txHash || '';
    const shortHash = hash ? `${hash.slice(0, 10)}…${hash.slice(-6)}` : '';
    const safeUrl = r.explorerUrl && /^https:\/\//i.test(r.explorerUrl) ? r.explorerUrl : null;
    const explorerLink = safeUrl && shortHash
      ? `<a href="${safeUrl}" target="_blank" rel="noopener">${shortHash} ↗</a>`
      : shortHash;
    const statusText = r.confirmed
      ? '✅ Confirmed'
      : r.reverted
        ? '❌ Reverted'
        : '⏳ Submitted';
    const tradeText = tx.swapMeta
      ? `${escapeHtml(tx.swapMeta.sellAmount)} ${escapeHtml(tx.swapMeta.sellToken)} → ${escapeHtml(tx.swapMeta.buyAmount)} ${escapeHtml(tx.swapMeta.buyToken)}`
      : escapeHtml(tx.description || 'Transaction');
    statusEl.innerHTML = `<div class="receipt-status-line"><span class="receipt-status-text">${statusText}</span><span class="receipt-trade-text">${tradeText}</span>${explorerLink ? `<span class="receipt-explorer">${explorerLink}</span>` : ''}</div>`;

    recordExecutionReply(data.reply);

    if (!r.confirmed && !r.reverted) {
      pollPendingTx(r, tx.swapMeta, statusEl);
    }

    fetchAgentBalance(vaultInput.value.trim());
  } catch (err) {
    statusEl.style.color = 'var(--error)';
    statusEl.textContent = `Error: ${err.message}`;
    buttons.forEach(b => b.disabled = false);
    btn.textContent = 'Retry';
  }
}

async function rejectDelegatedExecution(btn) {
  const container = btn.closest('.delegated-confirm');
  const msgEl = btn.closest('.msg');
  const operationId = msgEl._operationId;
  const tx = msgEl._pendingTx || msgEl._pendingTxList?.[0];
  const statusEl = container.querySelector('.exec-status');
  const buttons = container.querySelectorAll('.btn-agent-exec');
  buttons.forEach(b => b.disabled = true);
  btn.textContent = 'Cancelling…';
  if (statusEl) {
    statusEl.style.color = 'var(--accent)';
    statusEl.textContent = 'Cancelling the stored operation…';
  }

  try {
    if (!operationId) throw new Error('This confirmation is missing its stored operation. Please request a fresh quote.');
    const query = new URLSearchParams({
      vaultAddress: vaultInput.value.trim(),
      chainId: String(tx?.chainId || currentChainId),
    });
    const res = await fetch(`/api/delegation/operation/${encodeURIComponent(operationId)}?${query}`, {
      method: 'DELETE',
      headers: apiHeaders(),
    });
    captureSessionToken(res);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    container.innerHTML = '<div style="color:var(--muted);font-size:24px;">Execution cancelled.</div>';
    appendMessage('system', 'Execution cancelled.');
    recordExecutionReply('Execution cancelled by the operator.');
  } catch (err) {
    if (statusEl) {
      statusEl.style.color = 'var(--error)';
      statusEl.textContent = `Cancellation failed: ${err.message}`;
    }
    buttons.forEach(b => b.disabled = false);
    btn.textContent = 'Cancel';
  }
}

function showMultiDelegatedConfirmation(txList, note, operationId) {
  let tradesHtml = '';
  for (let i = 0; i < txList.length; i++) {
    const tx = txList[i];
    const meta = tx.swapMeta;
    const chain = CHAIN_NAMES[tx.chainId] || tx.chainId;
    const metricsHtml = formatTxMetrics(tx);
    if (meta) {
      tradesHtml += `
        <div class="multi-trade-row" data-tx-idx="${i}">
          <span class="trade-amount sell">${escapeHtml(meta.sellAmount)} ${escapeHtml(meta.sellToken)}</span>
          <span class="trade-arrow">→</span>
          <span class="trade-amount buy">~${escapeHtml(meta.buyAmount)} ${escapeHtml(meta.buyToken)}</span>
          <span class="trade-chain">${escapeHtml(chain)}</span>
          <span class="multi-tx-status"></span>
        </div>${metricsHtml}`;
    } else {
      tradesHtml += `
        <div class="multi-trade-row" data-tx-idx="${i}">
          <span class="trade-meta">${escapeHtml(tx.description || 'Transaction ' + (i + 1))} · ${escapeHtml(chain)}</span>
          <span class="multi-tx-status"></span>
        </div>${metricsHtml}`;
    }
  }

  const noteHtml = note ? `<div class="tx-fallback-note">${escapeHtml(note)}</div>` : '';

  const div = document.createElement('div');
  div.className = 'msg assistant compact';
  div.innerHTML = `
    <div class="delegated-confirm multi-tx">
      <div class="multi-tx-header">${txList.length} transactions to execute</div>
      ${tradesHtml}
      ${noteHtml}
      <div class="confirm-actions">
        <button class="btn-agent-exec approve" onclick="confirmMultiDelegatedExecution(this)">Execute All</button>
        <button class="btn-agent-exec reject" onclick="rejectDelegatedExecution(this)">Cancel</button>
      </div>
      <div class="exec-status"></div>
    </div>
  `;

  div._pendingTxList = txList;
  div._operationId = operationId;
  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
  return div;
}

async function confirmMultiDelegatedExecution(btn) {
  const container = btn.closest('.delegated-confirm');
  const msgEl = btn.closest('.msg');
  const txList = msgEl._pendingTxList;
  const operationId = msgEl._operationId;
  if (!txList || txList.length === 0) return;

  const statusEl = container.querySelector('.exec-status');
  const buttons = container.querySelectorAll('.btn-agent-exec');
  buttons.forEach(b => b.disabled = true);
  btn.textContent = 'Executing…';
  statusEl.style.color = 'var(--accent)';
  statusEl.textContent = `Executing the ${txList.length} displayed transactions…`;

  try {
    const data = await executeStoredOperation(operationId, txList[0].chainId);
    const results = data.executionResults || [];
    if (results.length !== txList.length) {
      throw new Error(data.reply || 'Execution did not return a result for every displayed transaction.');
    }

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const rowStatusEl = container.querySelector(`.multi-trade-row[data-tx-idx="${i}"] .multi-tx-status`);
      if (rowStatusEl) rowStatusEl.textContent = r.confirmed ? '✅' : r.reverted ? '❌' : '⏳';
      showTxReceiptCard(r, txList[i].swapMeta);
    }

    buttons.forEach(b => b.style.display = 'none');
    const allSuccess = results.every(r => r.confirmed && !r.reverted);
    statusEl.style.color = allSuccess ? 'var(--success)' : 'var(--error)';
    statusEl.textContent = allSuccess
      ? `All ${txList.length} displayed transactions executed successfully`
      : 'Some transactions failed or are still pending — see details above';
    recordExecutionReply(data.reply);
    fetchAgentBalance(vaultInput.value.trim());
  } catch (err) {
    statusEl.style.color = 'var(--error)';
    statusEl.textContent = `Error: ${err.message}`;
    buttons.forEach(b => b.disabled = false);
    btn.textContent = 'Retry';
  }
}

export {
  showDelegatedConfirmation, confirmDelegatedExecution,
  rejectDelegatedExecution,
  showMultiDelegatedConfirmation, confirmMultiDelegatedExecution,
};
