import {
  apiHeaders,
  connectedAddress,
  currentChainId,
  getSavedConversationId,
  setCurrentConversationId,
  vaultInput,
} from './state.js';
import { getAiRequestParams } from './settings.js';
import { ensureOperatorSession } from './session.js';

async function request(path, options = {}) {
  await ensureOperatorSession();
  const response = await fetch(path, {
    ...options,
    headers: apiHeaders(options.headers),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

function publish(conversations) {
  window.dispatchEvent(new CustomEvent('rigoblock:conversation-list', { detail: conversations }));
}

export async function selectConversation(id) {
  if (!id) return false;
  await ensureOperatorSession();
  setCurrentConversationId(id);
  window.dispatchEvent(new CustomEvent('rigoblock:conversation', { detail: id }));
  const { conversations } = await request('/api/conversations');
  publish(conversations);
  return true;
}

let pendingConversation = null;

export function createConversation(options = {}) {
  if (!pendingConversation) {
    pendingConversation = create(options).finally(() => { pendingConversation = null; });
  }
  return pendingConversation;
}

async function create(options) {
  if (!connectedAddress) {
    window.openWalletPicker();
    return null;
  }
  const ai = getAiRequestParams();
  const conversation = await request('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({
      title: options.title || 'New chat',
      preset: options.preset || 'trading',
      model: ai.aiModel,
      vaultAddress: vaultInput.value.trim() || undefined,
      chainId: currentChainId,
    }),
  });
  await selectConversation(conversation.id);
  return conversation;
}

export async function restoreConversations() {
  if (!connectedAddress) return false;
  try {
    const { conversations } = await request('/api/conversations');
    publish(conversations);
    if (conversations.length === 0) {
      setCurrentConversationId(null);
      window.dispatchEvent(new CustomEvent('rigoblock:conversation', { detail: null }));
      return false;
    }
    const saved = getSavedConversationId();
    const selected = conversations.find((conversation) => conversation.id === saved) || conversations[0];
    return await selectConversation(selected.id);
  } catch {
    publish([]);
    return false;
  }
}

export async function renameConversation(id, title) {
  const trimmed = title.trim();
  if (!trimmed) return;
  await request(`/api/conversations/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ title: trimmed }),
  });
  await restoreConversations();
}

export async function deleteConversation(id) {
  await request(`/api/conversations/${id}`, { method: 'DELETE' });
  await restoreConversations();
}
