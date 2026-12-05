import {
  connectedAddress, currentChainId, executionMode,
  setCurrentChainId, CHAIN_NAMES, TESTNET_CHAINS_LIST,
} from './state.js';
import { appendMessage } from './chat-ui.js';
import { applyTestnetState, updateChainDisplay } from './settings.js';
import { refreshDelegationStatus, syncExecutionMode } from './delegation-status.js';
import { showTransactionModal } from './tx-modal.js';
import { showDelegatedConfirmation, showMultiDelegatedConfirmation } from './tx-delegated.js';
import { showManualTxCard, showTxReceiptCard, pollPendingTx } from './tx-receipt.js';

export async function handleChatResponse(data) {
  if (data.chainSwitch) {
    setCurrentChainId(data.chainSwitch);
    updateChainDisplay();
    const isTestnet = TESTNET_CHAINS_LIST.some((chain) => chain.id === currentChainId);
    const toggle = document.getElementById('testnet-toggle');
    toggle.checked = isTestnet;
    applyTestnetState(isTestnet);
    localStorage.setItem('rigoblock_testnet', isTestnet);
    appendMessage('system', `Switched to ${CHAIN_NAMES[data.chainSwitch] || `chain ${data.chainSwitch}`}`);
    await refreshDelegationStatus();
  }

  syncExecutionMode();
  const transactions = data.transactions?.length ? data.transactions : data.transaction ? [data.transaction] : [];
  const isAgentTx = (tx) => executionMode === 'delegated' && !tx.operatorOnly && connectedAddress
    && tx.from?.toLowerCase() !== connectedAddress.toLowerCase();

  if (transactions.length > 1 && transactions.every(isAgentTx)) {
    showMultiDelegatedConfirmation(transactions, null, data.operationId);
  } else if (transactions.length > 1) {
    transactions.forEach(showManualTxCard);
  } else if (data.transaction) {
    if (isAgentTx(data.transaction)) showDelegatedConfirmation(data.transaction, null, data.operationId);
    else showTransactionModal(data.transaction);
  } else if (data.executionResult) {
    const receipt = showTxReceiptCard(data.executionResult, data.transaction?.swapMeta);
    if (!data.executionResult.confirmed && !data.executionResult.reverted && receipt) {
      pollPendingTx(data.executionResult, data.transaction?.swapMeta, receipt.querySelector('.receipt-details'));
    }
  } else if (data.executionResults) {
    data.executionResults.forEach(showTxReceiptCard);
  }

  if (data.suggestions?.length) {
    appendMessage('assistant', '', { suggestions: data.suggestions });
  }
}
