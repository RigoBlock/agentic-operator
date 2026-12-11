import {
  apiHeaders,
  authSignature,
  authTimestamp,
  captureSessionToken,
  connectedAddress,
  currentChainId,
  vaultInput,
} from '/frontend/state.js';
import { fetchWithPayment } from '/frontend/x402.js';

export async function executeStoredOperation(operationId, chainId) {
  if (!operationId) throw new Error('This confirmation is missing its stored operation. Please request a fresh quote.');
  const response = await fetchWithPayment('/api/delegation/execute', {
    method: 'POST',
    headers: apiHeaders(),
    body: JSON.stringify({
      operationId,
      vaultAddress: vaultInput.value.trim(),
      chainId: chainId || currentChainId,
      operatorAddress: connectedAddress,
      authSignature,
      authTimestamp,
      executionMode: 'delegated',
    }),
  });
  captureSessionToken(response);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `HTTP ${response.status}`);
    error.code = data.code;
    error.fallbackToManual = data.fallbackToManual;
    throw error;
  }
  return data;
}

export async function cancelStoredOperation(operationId, chainId) {
  if (!operationId) throw new Error('This confirmation is missing its stored operation. Please request a fresh quote.');
  const query = new URLSearchParams({
    vaultAddress: vaultInput.value.trim(),
    chainId: String(chainId || currentChainId),
  });
  const response = await fetch(`/api/delegation/operation/${encodeURIComponent(operationId)}?${query}`, {
    method: 'DELETE',
    headers: apiHeaders(),
  });
  captureSessionToken(response);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
