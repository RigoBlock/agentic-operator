/**
 * API wrappers — all fetch calls to the backend go through here.
 */

import {
  apiHeaders, connectedAddress, authSignature, authTimestamp,
  lastEventTimestamp, setLastEventTimestamp, captureSessionToken, clearSessionToken,
  getSessionToken,
} from './state.js';
import { fetchWithPayment } from './x402.js';

/**
 * POST /api/tools?toolName={name}
 */
export async function callTool(toolName, body, signal) {
  const res = await fetchWithPayment(`/api/tools?toolName=${toolName}`, {
    method: 'POST',
    headers: apiHeaders(),
    signal,
    body: JSON.stringify(body),
  });
  captureSessionToken(res);
  if (res.status === 401) {
    clearSessionToken();
  }
  // A non-JSON body is a Cloudflare-level error page (worker crash, gateway
  // 5xx) — surface its code instead of an empty "Unknown error".
  if (!(res.headers.get('content-type') || '').includes('application/json')) {
    const text = await res.text().catch(() => '');
    const cfCode = text.match(/cf-error-code[^0-9]{0,40}(\d{3,4})/i)?.[1]
      || text.match(/\bError\s+(\d{3,4})\b/)?.[1];
    const ray = text.match(/Ray ID:\s*(?:<[^>]*>\s*)?([0-9a-f]{16})/i)?.[1];
    return {
      ok: false,
      status: res.status,
      data: {
        error: `Service error (HTTP ${res.status}${cfCode ? `, Cloudflare ${cfCode}` : ''}${ray ? `, Ray ID ${ray}` : ''}) — please retry in a moment`,
      },
    };
  }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/**
 * Fetch delegation status for a vault.
 */
export async function fetchDelegationStatus(vault, allChains = false) {
  const url = `/api/delegation/status?vaultAddress=${vault}${allChains ? '&allChains=true' : ''}`;
  const res = await fetch(url, { headers: apiHeaders() });
  captureSessionToken(res);
  if (!res.ok) return null;
  return res.json();
}

/**
 * Fetch agent wallet ETH balance.
 */
const balanceRequests = new Map();

export async function fetchAgentBalance(vault) {
  if (!connectedAddress || (!getSessionToken() && !authSignature)) return null;
  if (balanceRequests.has(vault)) return balanceRequests.get(vault);
  const request = (async () => {
    const res = await fetch(`/api/delegation/balance?vaultAddress=${vault}`, { headers: apiHeaders() });
    captureSessionToken(res);
    if (res.status === 401) clearSessionToken();
    if (!res.ok) return null;
    return res.json();
  })();
  balanceRequests.set(vault, request);
  const result = await request;
  if (result) setTimeout(() => balanceRequests.delete(vault), 10_000);
  else balanceRequests.delete(vault);
  return result;
}

/**
 * Poll strategy events for a vault.
 */
export async function pollStrategyEvents(vault) {
  const res = await fetch(`/api/strategy-events?vault=${vault}&since=${lastEventTimestamp}`);
  if (!res.ok) return [];
  const { events } = await res.json();
  if (events && events.length > 0) {
    for (const ev of events) {
      if (ev.timestamp > lastEventTimestamp) setLastEventTimestamp(ev.timestamp);
    }
  }
  return events || [];
}


