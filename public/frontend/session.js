import {
  apiHeaders, authSignature, captureSessionToken, clearSessionToken,
  connectedAddress, getSessionToken, setAuthSignature, setAuthTimestamp,
} from './state.js';

let pendingSession = null;

export function ensureOperatorSession() {
  if (!pendingSession) {
    pendingSession = authenticateSession().finally(() => { pendingSession = null; });
  }
  return pendingSession;
}

async function authenticateSession() {
  if (!connectedAddress) throw new Error('Connect your wallet first.');
  if (getSessionToken() || authSignature) {
    const response = await fetch('/session', { method: 'POST', headers: apiHeaders() });
    if (response.ok) {
      captureSessionToken(response);
      return;
    }
    clearSessionToken();
    setAuthSignature(null);
    setAuthTimestamp(null);
  }
  if (!authSignature) {
    const { signAuthMessage } = await import('./wallet.js');
    if (!(await signAuthMessage())) throw new Error('Authentication was cancelled.');
  }
  const response = await fetch('/session', { method: 'POST', headers: apiHeaders() });
  captureSessionToken(response);
  if (!response.ok) throw new Error('Authentication failed. Please reconnect your wallet.');
}
