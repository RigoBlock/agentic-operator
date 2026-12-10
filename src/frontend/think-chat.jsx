import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useAgent } from 'agents/react';
import { useAgentChat } from '@cloudflare/think/react';
import {
  chatEl, commandHistory, connectedAddress, currentChainId,
  enterStoppingMode, exitStoppingMode, executionMode, autoExecuteMode,
  inputEl, setHistoryDraft, setHistoryIndex, vaultInput, getSessionToken, getDeviceId,
} from '/frontend/state.js';
import { appendMessage } from '/frontend/chat-ui.js';
import { getAiRequestParams, getSlippageBps, slippageOverrideKey } from '/frontend/settings.js';
import { openWalletPicker } from '/frontend/wallet.js';
import { ensureOperatorSession } from '/frontend/session.js';
import { ensureChatCredits } from '/frontend/payment-ui.js';
import { handleChatResponse } from '/frontend/chat-transactions.js';
import { createConversation } from '/frontend/conversations.js';
import { ConversationSidebar } from './conversations-ui.jsx';

const ZERO_VAULT = '0x0000000000000000000000000000000000000000';
const onboardingMarkup = chatEl.innerHTML;
const THINKING_ID = 'thinking-indicator';

function showThinking() {
  if (document.getElementById(THINKING_ID)) return;
  const indicator = document.createElement('div');
  indicator.id = THINKING_ID;
  indicator.className = 'msg system';
  indicator.textContent = 'Analyzing...';
  chatEl.appendChild(indicator);
  chatEl.scrollTop = chatEl.scrollHeight;
}

function clearThinking() {
  document.getElementById(THINKING_ID)?.remove();
}

function ChatBridge({ conversationId, initialMessage, onInitialSent }) {
  const agent = useAgent({
    agent: 'RigoblockAgent',
    name: `chat:${conversationId}`,
    query: async () => ({ session: getSessionToken(), device: getDeviceId() }),
  });
  const chat = useAgentChat({
    agent,
    experimental_throttle: 50,
    body: () => {
      const context = {
        vaultAddress: vaultInput.value.trim() || ZERO_VAULT,
        chainId: currentChainId,
        isBrowserRequest: true,
        executionMode,
      };
      if (localStorage.getItem(slippageOverrideKey()) === 'true') {
        context.slippageBps = getSlippageBps();
      }
      return {
        context,
        ...getAiRequestParams(),
        confirmExecution: executionMode === 'delegated' && autoExecuteMode === 'autonomous',
      };
    },
    onTurnEnd: async (event) => {
      if (!event.replay) clearThinking();
      if (event.outcome === 'completed' && !event.replay) {
        await handleChatResponse(await agent.call('getBrowserResponse', [event.requestId]));
      } else if (event.outcome === 'error' && !event.replay && event.error) {
        appendMessage('system', event.error);
      }
    },
  });
  const assistantCountAtSend = useRef(0);

  useEffect(() => {
    if (agent.connectionError) {
      agent.close();
      appendMessage('system', 'Agent connection stopped. Your message was not sent. Reconnect and try again.');
    }
  }, [agent.connectionError]);

  useEffect(() => {
    const assistantMessages = chat.messages.filter((message) => message.role === 'assistant');
    const latestAssistant = assistantMessages.at(-1);
    if (assistantMessages.length > assistantCountAtSend.current &&
      latestAssistant?.parts.some((part) => part.type === 'text' && part.text)) {
      clearThinking();
    }
    chatEl.innerHTML = '';
    for (const message of chat.messages) {
      if (message.role !== 'user' && message.role !== 'assistant') continue;
      for (const part of message.parts) {
        if (part.type === 'text' && part.text) {
          appendMessage(message.role, part.text);
        }
      }
    }
    if (chat.messages.length === 0) window.updateOnboardingVisibility?.();
    chatEl.scrollTop = chatEl.scrollHeight;
  }, [chat.messages]);

  useEffect(() => {
    if (chat.isStreaming) enterStoppingMode({ abort: chat.stop }, chat.stop);
    else exitStoppingMode();
    return exitStoppingMode;
  }, [chat.isStreaming]);

  const send = async () => {
    const text = inputEl.value.trim();
    if (!text || chat.isStreaming) return;
    try {
      if (!connectedAddress) {
        openWalletPicker();
        return;
      }
      assistantCountAtSend.current = chat.messages.filter((message) => message.role === 'assistant').length;
      showThinking();
      await ensureOperatorSession();
      if (!(await ensureChatCredits())) {
        clearThinking();
        return;
      }
      commandHistory.push(text);
      setHistoryIndex(-1);
      setHistoryDraft('');
      inputEl.value = '';
      inputEl.style.height = 'auto';
      await chat.sendMessage({ text });
    } catch (error) {
      clearThinking();
      appendMessage('system', error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    window.addEventListener('rigoblock:send', send);
    return () => window.removeEventListener('rigoblock:send', send);
  }, [agent, chat.sendMessage, chat.isStreaming]);

  useEffect(() => {
    if (!initialMessage) return;
    inputEl.value = initialMessage;
    void send();
    onInitialSent();
  }, [initialMessage]);

  return null;
}

function App() {
  const [conversationId, setConversationId] = useState(null);
  const [initialMessage, setInitialMessage] = useState(null);
  useEffect(() => {
    const update = (event) => setConversationId(event.detail);
    const send = async () => {
      if (conversationId) return;
      const text = inputEl.value.trim();
      if (!text) return;
      if (!connectedAddress) {
        openWalletPicker();
        return;
      }
      try {
        showThinking();
        await ensureOperatorSession();
        if (!(await ensureChatCredits())) {
          clearThinking();
          return;
        }
        const conversation = await createConversation({ title: text.slice(0, 60) });
        if (conversation) setInitialMessage(text);
        else clearThinking();
      } catch (error) {
        clearThinking();
        appendMessage('system', error instanceof Error ? error.message : String(error));
      }
    };
    window.addEventListener('rigoblock:conversation', update);
    window.addEventListener('rigoblock:send', send);
    return () => {
      window.removeEventListener('rigoblock:conversation', update);
      window.removeEventListener('rigoblock:send', send);
    };
  }, [conversationId]);
  useEffect(() => {
    if (!conversationId) {
      chatEl.innerHTML = onboardingMarkup;
      window.updateOnboardingVisibility?.();
    }
  }, [conversationId]);
  return conversationId ? <ChatBridge
    conversationId={conversationId}
    initialMessage={initialMessage}
    onInitialSent={() => setInitialMessage(null)}
  /> : null;
}

createRoot(document.getElementById('agent-status')).render(<App />);
createRoot(document.getElementById('conversation-sidebar')).render(<ConversationSidebar />);
