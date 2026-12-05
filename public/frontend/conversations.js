import {
  apiHeaders,
  chatEl,
  connectedAddress,
  currentChainId,
  currentConversationId,
  getSavedConversationId,
  setConversationHistory,
  setCurrentConversationId,
  vaultInput,
} from './state.js';
import { getAiRequestParams } from './settings.js';

async function request(path, options = {}) {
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
  select.innerHTML = '';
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
  const body = await request(`/api/conversations/${id}/messages`);
  setCurrentConversationId(id);
  setConversationHistory(body.messages || []);
  const onboarding = document.getElementById('pool-onboarding');
  chatEl.innerHTML = '';
  if (onboarding) chatEl.appendChild(onboarding);
  for (const message of body.messages || []) {
    window.appendMessage(message.role, message.content, null, true);
  }
  renderOptions(await request('/api/conversations').then((result) => result.conversations));
  return true;
}

export async function createConversation(options = {}) {
  if (!connectedAddress) return null;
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
    if (conversations.length === 0) {
      return !!(await createConversation());
    }
    const saved = getSavedConversationId();
    const selected = conversations.find((conversation) => conversation.id === saved) || conversations[0];
    return await selectConversation(selected.id);
  } catch {
    return false;
  }
}

export async function deleteActiveConversation() {
  if (!currentConversationId) return;
  await request(`/api/conversations/${currentConversationId}`, { method: 'DELETE' });
  setCurrentConversationId(null);
  setConversationHistory([]);
  await restoreConversations();
}

export function conversationControls() {
  const select = document.getElementById('conversation-select');
  select?.addEventListener('change', () => selectConversation(select.value));
  document.getElementById('new-chat-btn')?.addEventListener('click', () => createConversation());
  document.getElementById('delete-chat-btn')?.addEventListener('click', () => deleteActiveConversation());
}
