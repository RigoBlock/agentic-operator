import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { useAgent } from 'agents/react';
import { useAgentChat } from '@cloudflare/think/react';
import {
  chatEl, commandHistory, connectedAddress, currentChainId,
  enterStoppingMode, exitStoppingMode, executionMode, autoExecuteMode,
  inputEl, setHistoryDraft, setHistoryIndex, vaultInput, getSessionToken, getDeviceId,
  setCurrentChainId, CHAIN_NAMES, TESTNET_CHAINS_LIST,
} from '/frontend/state.js';
import { getAiRequestParams, getSlippageBps, slippageOverrideKey, applyTestnetState } from '/frontend/settings.js';
import { openWalletPicker } from '/frontend/wallet.js';
import { ensureOperatorSession } from '/frontend/session.js';
import { ensureChatCredits } from '/frontend/payment-ui.js';
import { refreshDelegationStatus, syncExecutionMode } from '/frontend/delegation-status.js';
import { showTransactionModal } from '/frontend/tx-modal.js';
import { fetchAgentBalance } from '/frontend/api.js';
import { createConversation } from '/frontend/conversations.js';
import { ConversationSidebar } from './conversations-ui.jsx';
import { ChatMessage, SystemMessage } from './chat-output.jsx';
import { cancelStoredOperation, executeStoredOperation } from './turn-actions.js';

const ZERO_VAULT = '0x0000000000000000000000000000000000000000';
const onboardingMarkup = chatEl.innerHTML;

function ChatBridge({ conversationId, initialMessage, onInitialSent, thinking, setThinking, notices, notify }) {
  const [turnResponses, setTurnResponses] = useState({});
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
      if (localStorage.getItem(slippageOverrideKey()) === 'true') context.slippageBps = getSlippageBps();
      return {
        context,
        ...getAiRequestParams(),
        confirmExecution: executionMode === 'delegated' && autoExecuteMode === 'autonomous',
      };
    },
    onTurnEnd: async (event) => {
      if (event.replay) return;
      setThinking(false);
      if (event.outcome === 'completed') {
        try {
          const response = await agent.call('getBrowserResponse', [event.requestId]);
          setTurnResponses((current) => ({ ...current, [event.requestId]: response }));
          if (response.chainSwitch) {
            setCurrentChainId(response.chainSwitch);
            const isTestnet = TESTNET_CHAINS_LIST.some((chain) => chain.id === response.chainSwitch);
            document.getElementById('testnet-toggle').checked = isTestnet;
            applyTestnetState(isTestnet);
            localStorage.setItem('rigoblock_testnet', String(isTestnet));
            notify(`Switched to ${CHAIN_NAMES[response.chainSwitch] || `chain ${response.chainSwitch}`}`);
            await refreshDelegationStatus();
          }
          syncExecutionMode();
        } catch (error) {
          notify(error instanceof Error ? error.message : String(error));
        }
      } else if (event.outcome === 'error' && event.error) {
        notify(event.error);
      }
    },
  });

  useEffect(() => {
    let active = true;
    agent.call('getBrowserResponses').then((responses) => {
      if (active) setTurnResponses(responses);
    }).catch((error) => notify(error instanceof Error ? error.message : String(error)));
    return () => { active = false; };
  }, [conversationId]);

  useEffect(() => {
    if (!agent.connectionError) return;
    agent.close();
    notify('Agent connection stopped. Your message was not sent. Reconnect and try again.');
  }, [agent.connectionError]);

  useEffect(() => {
    const latestAssistant = chat.messages.filter((message) => message.role === 'assistant').at(-1);
    if (latestAssistant?.parts.some((part) => part.type === 'text' && part.text)) setThinking(false);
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
      setThinking(true);
      await ensureOperatorSession();
      if (!(await ensureChatCredits())) {
        setThinking(false);
        return;
      }
      commandHistory.push(text);
      setHistoryIndex(-1);
      setHistoryDraft('');
      inputEl.value = '';
      inputEl.style.height = 'auto';
      await chat.sendMessage({ text });
    } catch (error) {
      setThinking(false);
      notify(error instanceof Error ? error.message : String(error));
    }
  };
  const sendRef = useRef(send);
  sendRef.current = send;

  useEffect(() => {
    const listener = () => sendRef.current();
    window.addEventListener('rigoblock:send', listener);
    return () => window.removeEventListener('rigoblock:send', listener);
  }, []);

  useEffect(() => {
    if (!initialMessage) return;
    inputEl.value = initialMessage;
    void sendRef.current();
    onInitialSent();
  }, [initialMessage]);

  const persistExecution = async (requestId, execution) => {
    const response = await agent.call('recordBrowserExecution', [requestId, execution]);
    setTurnResponses((current) => ({ ...current, [requestId]: response }));
    return response;
  };
  const execute = async (requestId, operationId, chainId) => {
    const execution = await executeStoredOperation(operationId, chainId);
    await persistExecution(requestId, execution);
    await fetchAgentBalance(vaultInput.value.trim(), chainId).catch(() => null);
  };
  const cancel = async (requestId, operationId, chainId) => {
    await cancelStoredOperation(operationId, chainId);
    await persistExecution(requestId, { cancelled: true });
  };

  return createPortal(
    <>
      {chat.messages.filter((message) => message.role === 'user' || message.role === 'assistant').map((message) => {
        const requestId = message.metadata?.rigoblock?.requestId;
        return (
          <ChatMessage
            key={message.id}
            message={message}
            response={turnResponses[requestId]}
            onExecute={(operationId, chainId) => execute(requestId, operationId, chainId)}
            onCancel={(operationId, chainId) => cancel(requestId, operationId, chainId)}
            onManual={showTransactionModal}
            onSuggestion={(suggestion) => {
              inputEl.value = suggestion;
              void sendRef.current();
            }}
          />
        );
      })}
      {notices.map((notice) => <SystemMessage key={notice.id}>{notice.text}</SystemMessage>)}
      {thinking && <SystemMessage thinking>Analyzing…</SystemMessage>}
    </>,
    chatEl,
  );
}

function App() {
  const [conversationId, setConversationId] = useState(null);
  const [initialMessage, setInitialMessage] = useState(null);
  const [thinking, setThinking] = useState(false);
  const [notices, setNotices] = useState([]);
  const notify = (text) => setNotices((current) => [...current, { id: crypto.randomUUID(), text }]);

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
        setThinking(true);
        await ensureOperatorSession();
        if (!(await ensureChatCredits())) {
          setThinking(false);
          return;
        }
        const conversation = await createConversation({ title: text.slice(0, 60) });
        if (conversation) setInitialMessage(text);
        else setThinking(false);
      } catch (error) {
        setThinking(false);
        notify(error instanceof Error ? error.message : String(error));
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
    if (conversationId) return;
    chatEl.innerHTML = onboardingMarkup;
    setNotices([]);
    window.updateOnboardingVisibility?.();
  }, [conversationId]);

  if (conversationId) {
    return <ChatBridge
      conversationId={conversationId}
      initialMessage={initialMessage}
      onInitialSent={() => setInitialMessage(null)}
      thinking={thinking}
      setThinking={setThinking}
      notices={notices}
      notify={notify}
    />;
  }
  return createPortal(
    <>
      {notices.map((notice) => <SystemMessage key={notice.id}>{notice.text}</SystemMessage>)}
      {thinking && <SystemMessage thinking>Analyzing…</SystemMessage>}
    </>,
    chatEl,
  );
}

createRoot(document.getElementById('agent-status')).render(<App />);
createRoot(document.getElementById('conversation-sidebar')).render(<ConversationSidebar />);
