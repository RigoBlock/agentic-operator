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
import { handleChatResponse } from '/frontend/chat-transactions.js';
import { createConversation } from '/frontend/conversations.js';

const ZERO_VAULT = '0x0000000000000000000000000000000000000000';

function messageText(message) {
  return message.parts.filter((part) => part.type === 'text').map((part) => part.text).join('');
}

function ChatBridge({ conversationId }) {
  const agent = useAgent({
    agent: 'RigoblockAgent',
    name: `chat:${conversationId}`,
    query: async () => ({ session: getSessionToken(), device: getDeviceId() }),
  });
  const chat = useAgentChat({
    agent,
    experimental_throttle: 50,
    getInitialMessages: null,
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
      if (event.outcome === 'completed' && !event.replay) {
        await handleChatResponse(await agent.call('getBrowserResponse'));
      } else if (event.outcome === 'error' && !event.replay) {
        appendMessage('system', event.error || 'The agent could not complete this turn.');
      }
    },
  });

  useEffect(() => {
    if (agent.connectionError) {
      agent.close();
      appendMessage('system', 'Agent connection stopped. Your message was not sent. Reconnect and try again.');
    }
  }, [agent.connectionError]);

  useEffect(() => {
    chatEl.innerHTML = '';
    for (const message of chat.messages) {
      const text = messageText(message);
      if (text && (message.role === 'user' || message.role === 'assistant')) {
        appendMessage(message.role, text);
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

  useEffect(() => {
    const send = async () => {
      const text = inputEl.value.trim();
      if (!text || chat.isStreaming) return;
      try {
        if (!connectedAddress) {
          openWalletPicker();
          return;
        }
        await ensureOperatorSession();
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
    window.addEventListener('rigoblock:send', send);
    window.autoProgressAfterTx = (description) => {
      const reply = messageText(chat.messages.filter((message) => message.role === 'assistant').at(-1) || { parts: [] });
      if (!/step\s+\d+\s*(of|\/)\s*\d+|next\s+step|after\s+this|then\s+(i['’]ll|we['’]ll)/i.test(reply)) return;
      return chat.sendMessage({
        text: `Transaction confirmed${description ? `: ${description}` : ''}. Continue to the next step.`,
      });
    };
    return () => window.removeEventListener('rigoblock:send', send);
  }, [agent, chat.sendMessage, chat.isStreaming]);

  return null;
}

function App() {
  const [conversationId, setConversationId] = useState(null);
  const pendingSend = useRef(false);
  useEffect(() => {
    const update = (event) => setConversationId(event.detail);
    const send = async () => {
      if (conversationId) return;
      const conversation = await createConversation();
      pendingSend.current = !!conversation;
    };
    window.addEventListener('rigoblock:conversation', update);
    window.addEventListener('rigoblock:send', send);
    return () => {
      window.removeEventListener('rigoblock:conversation', update);
      window.removeEventListener('rigoblock:send', send);
    };
  }, [conversationId]);
  useEffect(() => {
    if (!conversationId || !pendingSend.current) return;
    pendingSend.current = false;
    const timer = setTimeout(() => window.dispatchEvent(new Event('rigoblock:send')), 0);
    return () => clearTimeout(timer);
  }, [conversationId]);
  return conversationId ? <ChatBridge conversationId={conversationId} /> : null;
}

createRoot(document.getElementById('agent-status')).render(<App />);
