import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useAgent } from 'agents/react';
import { useAgentChat } from '@cloudflare/think/react';
import {
  apiHeaders, authSignature, captureSessionToken, chatEl,
  clearSessionToken, commandHistory, connectedAddress, currentChainId,
  enterStoppingMode, exitStoppingMode, executionMode, autoExecuteMode,
  getSessionToken, inputEl, setAuthSignature, setAuthTimestamp,
  setHistoryDraft, setHistoryIndex, vaultInput,
} from '../../public/frontend/state.js';
import { appendMessage } from '../../public/frontend/chat-ui.js';
import { getAiRequestParams, getSlippageBps, slippageOverrideKey } from '../../public/frontend/settings.js';
import { openWalletPicker, signAuthMessage } from '../../public/frontend/wallet.js';
import { handleChatResponse } from '../../public/frontend/chat-transactions.js';

const ZERO_VAULT = '0x0000000000000000000000000000000000000000';

async function authenticateSession() {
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
  if (!authSignature && !(await signAuthMessage())) throw new Error('Authentication was cancelled.');
  const response = await fetch('/session', { method: 'POST', headers: apiHeaders() });
  captureSessionToken(response);
  if (!response.ok) throw new Error('Authentication failed. Please reconnect your wallet.');
}

function messageText(message) {
  return message.parts.filter((part) => part.type === 'text').map((part) => part.text).join('');
}

function ChatBridge({ conversationId }) {
  const agent = useAgent({ agent: 'RigoblockAgent', name: `chat:${conversationId}` });
  const chat = useAgentChat({
    agent,
    experimental_throttle: 50,
    onTurnEnd: async (event) => {
      if (event.outcome === 'completed' && !event.replay) {
        await handleChatResponse(await agent.call('getBrowserResponse'));
      } else if (event.outcome === 'error' && !event.replay) {
        appendMessage('system', event.error || 'The agent could not complete this turn.');
      }
    },
  });

  useEffect(() => {
    chatEl.innerHTML = '';
    for (const message of chat.messages) {
      const text = messageText(message);
      if (text && (message.role === 'user' || message.role === 'assistant')) {
        appendMessage(message.role, text);
      }
    }
    chatEl.scrollTop = chatEl.scrollHeight;
  }, [chat.messages]);

  useEffect(() => {
    if (chat.isStreaming) enterStoppingMode({ abort: chat.stop }, chat.stop);
    else exitStoppingMode();
    return exitStoppingMode;
  }, [chat.isStreaming]);

  useEffect(() => {
    window.sendMessage = async () => {
      const text = inputEl.value.trim();
      if (!text || chat.isStreaming) return;
      try {
        if (!connectedAddress) {
          openWalletPicker();
          return;
        }
        await authenticateSession();
        const context = {
          vaultAddress: vaultInput.value.trim() || ZERO_VAULT,
          chainId: currentChainId,
          isBrowserRequest: true,
          executionMode,
        };
        const configuration = {
          context,
          ...getAiRequestParams(),
          confirmExecution: executionMode === 'delegated' && autoExecuteMode === 'autonomous',
        };
        if (localStorage.getItem(slippageOverrideKey()) === 'true') {
          context.slippageBps = getSlippageBps();
        }
        await agent.call('configureBrowserTurn', [configuration]);
        commandHistory.push(text);
        setHistoryIndex(-1);
        setHistoryDraft('');
        inputEl.value = '';
        inputEl.style.height = 'auto';
        await chat.sendMessage({ text });
      } catch (error) {
        appendMessage('system', error instanceof Error ? error.message : String(error));
      }
    };
    window.autoProgressAfterTx = (description) => {
      const reply = messageText(chat.messages.filter((message) => message.role === 'assistant').at(-1) || { parts: [] });
      if (!/step\s+\d+\s*(of|\/)\s*\d+|next\s+step|after\s+this|then\s+(i['’]ll|we['’]ll)/i.test(reply)) return;
      return chat.sendMessage({
        text: `Transaction confirmed${description ? `: ${description}` : ''}. Continue to the next step.`,
      });
    };
  }, [agent, chat.sendMessage, chat.isStreaming]);

  return null;
}

function App() {
  const [conversationId, setConversationId] = useState(null);
  useEffect(() => {
    const update = (event) => setConversationId(event.detail);
    window.addEventListener('rigoblock:conversation', update);
    return () => window.removeEventListener('rigoblock:conversation', update);
  }, []);
  return conversationId ? <ChatBridge conversationId={conversationId} /> : null;
}

createRoot(document.body.appendChild(document.createElement('div'))).render(<App />);
