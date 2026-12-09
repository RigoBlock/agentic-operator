import {
  apiHeaders,
  connectedAddress,
  currentChainId,
  currentConversationId,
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

function renderOptions(conversations) {
  const select = document.getElementById('conversation-select');
  if (!select) return;
  select.innerHTML = conversations.length ? '' : '<option value="">No conversations</option>';
  for (const conversation of conversations) {
    const option = document.createElement('option');
    option.value = conversation.id;
    option.textContent = conversation.title;
    select.appendChild(option);
  }
  select.value = currentConversationId || '';
}

export async function selectConversation(id) {
  if (!id) return false;
  await ensureOperatorSession();
  setCurrentConversationId(id);
  window.dispatchEvent(new CustomEvent('rigoblock:conversation', { detail: id }));
  renderOptions(await request('/api/conversations').then((result) => result.conversations));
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
      title: options.title || 'Trading chat',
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
    if (conversations.length === 0) {
      setCurrentConversationId(null);
      window.dispatchEvent(new CustomEvent('rigoblock:conversation', { detail: null }));
      renderOptions([]);
      return false;
    }
    const saved = getSavedConversationId();
    const selected = conversations.find((conversation) => conversation.id === saved) || conversations[0];
    return await selectConversation(selected.id);
  } catch {
    renderOptions([]);
    return false;
  }
}

export async function deleteActiveConversation() {
  if (!currentConversationId) return;
  await request(`/api/conversations/${currentConversationId}`, { method: 'DELETE' });
  setCurrentConversationId(null);
  window.dispatchEvent(new CustomEvent('rigoblock:conversation', { detail: null }));
  await restoreConversations();
}

export function conversationControls() {
  const select = document.getElementById('conversation-select');
  select?.addEventListener('change', () => selectConversation(select.value));
  document.getElementById('new-chat-btn')?.addEventListener('click', () => createConversation());
  document.getElementById('delete-chat-btn')?.addEventListener('click', () => deleteActiveConversation());
}
