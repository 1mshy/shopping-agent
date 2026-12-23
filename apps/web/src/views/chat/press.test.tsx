// Pressing a suggestion's reference, without a page: the button's own handler, and what the view gives
// it. That a browser then moves the focus and scrolls is not shown here.
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { ConversationController } from '../../chat/conversation.ts';
import { answered, conversation, FakeServer } from '../../chat/fixtures.ts';
import { ConversationView } from './ConversationView.tsx';
import { cardElementId } from './ProposalCard.tsx';
import type { MessageItem } from './Reply.tsx';

type Props = Parameters<typeof MessageItem>[0];
const drawn: Props[] = [];
vi.mock('./Reply.tsx', async (original) => {
  const real = await original<typeof import('./Reply.tsx')>();
  return {
    ...real,
    MessageItem: (props: Props) => {
      drawn.push(props);
      return real.MessageItem(props);
    },
  };
});
afterEach(() => vi.unstubAllGlobals());

/** Every element drawn, the components among them called: those of a message use no hook. */
function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== 'object' || node === null || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  const { type, props } = element;
  const inside =
    typeof type === 'function' ? (type as (p: object) => ReactNode)(props) : props.children;
  return [element, ...elements(inside as ReactNode)];
}

it('sends the focus to the card of the suggestion pressed', async () => {
  const names = (id: number) =>
    ({ kind: 'proposal', proposalId: id, change: 'create_watch', state: 'pending' }) as const;
  const server = new FakeServer();
  const controller = new ConversationController(1, server.deps);
  controller.start();
  const proposals = [800, 801].map((id) => ({ id, state: 'pending' as const }));
  const messages = [answered(2, { segments: [names(801), names(800)] })];
  await server.last().answer(conversation(messages, { proposals }));
  const html = renderToStaticMarkup(
    <ConversationView
      controller={controller}
      onOpen={() => {}}
      onBack={() => {}}
      newConversation={null}
    />,
  );
  const focused: string[] = [];
  vi.stubGlobal('document', {
    getElementById: (id: string) =>
      html.includes(`<article id="${id}" tabindex="-1"`) ? { focus: () => focused.push(id) } : null,
  });
  const { MessageItem: Item } = await import('./Reply.tsx');
  const [message] = drawn;
  if (message === undefined) throw new Error('no message was drawn');
  const buttons = elements(Item({ ...message, children: null })).filter(
    ({ type, props }) => type === 'button' && props.className === 'ref-button',
  );
  expect(buttons.map((b) => b.props.children)).toEqual(['Suggestion B', 'Suggestion A']);
  for (const { props } of buttons) (props.onClick as () => void)();
  expect(focused).toEqual([801, 800].map(cardElementId));
});
