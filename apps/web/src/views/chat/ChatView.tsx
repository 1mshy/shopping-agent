// The chat's one route (S§5.12), loaded only when it is opened: the list of conversations, or one of
// them. The app shell gives this a key per conversation, so each has a controller of its own.
import { useEffect, useState } from 'react';
import { ConversationController } from '../../chat/conversation.ts';
import { BROWSER_DEPS } from '../../chat/deps.ts';
import { ListController } from '../../chat/list.ts';
import { ConversationList, ListError, StartButton } from './ConversationList.tsx';
import { ConversationView } from './ConversationView.tsx';
import './chat.css';

export default function ChatView({
  id,
  onOpen,
  onBack,
}: {
  /** The conversation opened; null for the list. */
  id: number | null;
  onOpen: (id: number) => void;
  onBack: () => void;
}) {
  const [list] = useState(() => new ListController(BROWSER_DEPS));
  const [conversation] = useState(() =>
    id === null ? null : new ConversationController(id, BROWSER_DEPS),
  );
  useEffect(() => () => list.leave(), [list]);
  if (conversation === null) return <ConversationList controller={list} onOpen={onOpen} />;
  return (
    <ConversationView
      controller={conversation}
      onOpen={onOpen}
      onBack={onBack}
      newConversation={
        <>
          <StartButton controller={list} onOpen={onOpen} />
          <ListError controller={list} />
        </>
      }
    />
  );
}
