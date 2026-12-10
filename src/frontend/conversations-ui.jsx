import React, { useEffect, useState } from 'react';
import { Button, DropdownMenu, Input } from '@cloudflare/kumo';
import { DotsThreeVertical, PencilSimple, Plus, Trash } from '@phosphor-icons/react';
import {
  createConversation,
  deleteConversation,
  renameConversation,
  selectConversation,
} from '/frontend/conversations.js';

export function ConversationSidebar() {
  const [conversations, setConversations] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const list = (event) => setConversations(event.detail);
    const active = (event) => setActiveId(event.detail);
    window.addEventListener('rigoblock:conversation-list', list);
    window.addEventListener('rigoblock:conversation', active);
    return () => {
      window.removeEventListener('rigoblock:conversation-list', list);
      window.removeEventListener('rigoblock:conversation', active);
    };
  }, []);

  async function run(action) {
    setError('');
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return <>
    <Button className="new-chat-button" variant="primary" onClick={() => run(() => createConversation())}>
      <Plus size={16} /> New chat
    </Button>
    {error && <p className="conversation-error" role="alert">{error}</p>}
    <div className="conversation-list" aria-label="Chats">
      {conversations.length === 0 && <p className="conversation-empty">No conversations yet</p>}
      {conversations.map((conversation) => <div
        className={`conversation-row${conversation.id === activeId ? ' active' : ''}`}
        key={conversation.id}
      >
        {editingId === conversation.id ? <Input
          aria-label="Chat name"
          autoFocus
          defaultValue={conversation.title}
          onBlur={(event) => run(async () => {
            await renameConversation(conversation.id, event.currentTarget.value);
            setEditingId(null);
          })}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key === 'Escape') setEditingId(null);
          }}
        /> : <button
          className="conversation-title"
          type="button"
          title={conversation.title}
          onClick={() => run(() => selectConversation(conversation.id))}
        >
          {conversation.title}
        </button>}
        <DropdownMenu>
          <DropdownMenu.Trigger aria-label={`Actions for ${conversation.title}`}>
            <Button variant="ghost" size="sm" aria-label={`Actions for ${conversation.title}`}><DotsThreeVertical size={18} /></Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content>
            <DropdownMenu.Item icon={<PencilSimple size={16} />} onClick={() => setEditingId(conversation.id)}>
              Edit chat name
            </DropdownMenu.Item>
            <DropdownMenu.Item variant="danger" icon={<Trash size={16} />} onClick={() => run(() => deleteConversation(conversation.id))}>
              Delete
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu>
      </div>)}
    </div>
  </>;
}
