// Pressing a suggestion's reference, and answering what a card asks, without a page: the elements' own
// handlers, and what the view gives them. That a browser then moves the focus and scrolls is not shown here.
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { cardView } from '../../chat/card.ts';
import { ConversationController } from '../../chat/conversation.ts';
import { answered, asGiven, asking, card, conversation, FakeServer } from '../../chat/fixtures.ts';
import { ProposalController } from '../../chat/proposal.ts';
import { ConversationView } from './ConversationView.tsx';
import { cardElementId, TargetQuestion } from './ProposalCard.tsx';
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

it('takes the target price typed on a card, and the other choice', async () => {
  const server = new FakeServer();
  const controller = new ProposalController(8, server.deps);
  controller.open();
  await server.last().answer(card({ change: asking() }));
  /** The question as it is drawn now: the amount's radio, the field, the other choice's radio. */
  const inputs = () => {
    const { ask } = cardView(card({ change: asking() }), asGiven, controller.state());
    if (ask === null) throw new Error('nothing is asked');
    return elements(TargetQuestion({ ask, controller, disabled: false }))
      .filter(({ type }) => type === 'input')
      .map(({ props }) => props);
  };
  const held = () => inputs().map((p) => p.checked ?? p.value);
  const change = (i: number, value?: string) => {
    const input = inputs()[i];
    if (input === undefined) throw new Error('no such input');
    (input.onChange as (e: object) => void)({ target: { value } });
  };
  expect(held()).toEqual([false, '', false]);
  change(1, '850');
  expect(held()).toEqual([true, '850', false]);
  change(2);
  expect(held()).toEqual([false, '850', true]);
  change(0);
  expect(held()).toEqual([true, '850', false]);
  // One question a card: its radios are one group, apart from another card's.
  expect(new Set(inputs().flatMap((p) => p.name ?? [])).size).toBe(1);
});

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
