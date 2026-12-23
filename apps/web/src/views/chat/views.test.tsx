// What the chat's components draw, as markup (`react-dom/server`, which runs no effect and no click):
// what only a browser shows, focus and announcements among it, is not tested here.
import type { ConversationResponse } from '@agentic-dasher/shared';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { hashOf, viewFromHash } from '../../App.tsx';
import { ConversationController } from '../../chat/conversation.ts';
import {
  answered,
  asked,
  card,
  conversation,
  createChange,
  FakeServer,
  price,
  refusal,
  words,
} from '../../chat/fixtures.ts';
import { ListController } from '../../chat/list.ts';
import { ProposalController } from '../../chat/proposal.ts';
import { t } from '../../strings.ts';
import { ConversationList } from './ConversationList.tsx';
import { ConversationView } from './ConversationView.tsx';
import { ProposalCard } from './ProposalCard.tsx';

const c = t.chat;
const nothing = () => {};
const draw = (node: ReactNode) => renderToStaticMarkup(node);
/** What is read, tags gone and nothing put in their place. */
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&amp;', '&');

async function shown(stored: ConversationResponse, then?: (s: FakeServer) => Promise<unknown>) {
  const server = new FakeServer();
  const controller = new ConversationController(1, server.deps);
  controller.start();
  await server.last().answer(stored);
  await then?.(server);
  return draw(
    <ConversationView
      controller={controller}
      onOpen={nothing}
      onBack={nothing}
      newConversation={<button type="button">{c.start}</button>}
    />,
  );
}

describe('a reply on screen', () => {
  it('has each segment in its place with space on both sides (requirement 1)', async () => {
    const html = await shown(
      conversation([
        answered(2, {
          segments: [
            words('See'),
            { kind: 'proposal', proposalId: 8, change: 'create_watch', state: 'pending' },
            words('or'),
            { kind: 'missing', of: 'watch', id: 4 },
            words('at'),
            { kind: 'store', listingId: 57, host: 'shop.example' },
            words('now'),
          ],
        }),
      ]),
    );
    expect(textOf(html).replace(/ +/g, ' ')).toContain(
      `See ${c.proposalRef(8)} or ${c.missing.watch} at shop.example now `,
    );
  });

  it('keeps the words around a price out of its block (a scale word cannot join it)', async () => {
    const html = await shown(
      conversation([answered(2, { segments: [words('It costs'), price(), words('lakh, 万')] })]),
    );
    const block = /<div class="figure">.*?<\/div>/s.exec(html)?.[0] ?? '';
    expect(block).toContain('<bdi class="price">CA$900.00</bdi>');
    expect(textOf(block)).toContain(c.figureLabel);
    expect(block).not.toMatch(/lakh|万|It costs/);
    expect(html).toMatch(/<bdi class="words">It costs<\/bdi> +<div class="figure">/);
    expect(html).toMatch(/<\/div> +<bdi class="words">lakh, 万<\/bdi>/);
    // What it is a price of stands in the same block.
    for (const beside of ['Widget Pro', 'shop.example', 'Read on', 'Condition', 'In search 3']) {
      expect(textOf(block)).toContain(beside);
    }
  });

  it('is plain text: no markup, link or entity of the assistant’s or a store’s', async () => {
    const hostile = '<b>**bold**</b> [x](https://evil.example) &amp; \u202e';
    const html = await shown(
      conversation([
        asked(1, { text: hostile }),
        answered(2, { segments: [words(hostile), price({ title: hostile })] }),
      ]),
    );
    expect(html).not.toMatch(/<b>|href="https/);
    expect(textOf(html).split(hostile)).toHaveLength(4);
    // Each is isolated, so the mark that turns the direction ends with it.
    expect(html.match(/\u202e<\/bdi>/g)).toHaveLength(3);
  });

  it('is labelled the assistant’s only when the words are (requirements 2 and 10)', async () => {
    const label = (html: string) => /<li class="message by-[a-z]+"><h2>(.*?)<\/h2>/.exec(html)?.[1];
    expect(label(await shown(conversation([answered(2)])))).toBe('Assistant');
    const dear = await shown(conversation([answered(2, { ending: 'too_dear' })]));
    expect(label(dear)).toBe('This app');
    expect(dear).toContain('href="#/settings"');
    expect(dear).toContain(c.start);
    const old = await shown(conversation([answered(2, { ending: 'not_recorded' })]));
    expect(label(old)).toBe(c.by.unknown);
    const empty = await shown(conversation([answered(2, { segments: [words('\u200b')] })]));
    expect(label(empty)).toBe('This app');
    expect(empty).toContain(c.emptyReply);
    expect(empty).not.toContain('class="reply"');
  });
});

describe('the conversation on screen', () => {
  it('says that a message was not answered, and shows one that looks blank', async () => {
    const html = await shown(conversation([asked(1, { reply: 'none', text: '\u2060' })]));
    expect(html).toContain(c.notAnswered);
    expect(html).toContain(c.nothingVisible);
  });

  it('offers Stop while an answer is followed, and to follow again when it is not', async () => {
    const running = conversation([asked(1, { reply: 'running' })], { run: { answers: 1 } });
    const live = await shown(running);
    expect(live).toContain(c.stop);
    expect(live).not.toContain(c.followAgain);
    expect(live).toMatch(new RegExp(`<div role="status" aria-live="polite">.*${c.progressAsking}`));
    const lost = await shown(running, (s) => s.stream().fail(true));
    for (const words of [c.stop, c.followAgain, c.readAgain]) expect(lost).toContain(words);
    const over = await shown(running, (s) => s.stream().send('end', { messageId: 2 }));
    expect(over).not.toContain(c.stop);
  });

  it('labels the box, and is one sentence with a way back when it does not exist', async () => {
    const html = await shown(conversation());
    const id = /<textarea id="([^"]+)"/.exec(html)?.[1];
    expect(html).toContain(`<label for="${id}">${c.inputLabel}</label>`);
    const server = new FakeServer();
    const gone = new ConversationController(1, server.deps);
    gone.start();
    await server.last().refuse(refusal(404, 'not_found'));
    const alone = draw(
      <ConversationView
        controller={gone}
        onOpen={nothing}
        onBack={nothing}
        newConversation={null}
      />,
    );
    expect(textOf(alone)).toBe(`${c.back}${c.error.not_found}`);
  });

  it('keeps the suggestions of an answer that left no message', async () => {
    const html = await shown(conversation([], { proposals: [{ id: 8, state: 'pending' }] }));
    expect(html).toContain(c.looseProposals);
    expect(html).toContain('id="chat-suggestion-8"');
  });
});

describe('the card on screen (requirements 11 and 12)', () => {
  async function drawn(over: Parameters<typeof card>[0], then?: (s: FakeServer) => unknown) {
    const server = new FakeServer();
    const controller = new ProposalController(8, server.deps);
    controller.open();
    await server.last().answer(card(over));
    if (then) {
      void controller.decide('confirm');
      await then(server);
    }
    return draw(<ProposalCard controller={controller} />);
  }
  const button = (html: string, label: string) =>
    new RegExp(`<button[^>]*>${label}</button>`).exec(html)?.[0] ?? null;

  it('has both buttons while a confirmation would apply', async () => {
    const html = await drawn({});
    expect(button(html, c.confirm)).not.toMatch(/disabled/);
    expect(button(html, c.dismiss)).not.toMatch(/disabled/);
    expect(html).toContain('CA$800.00');
  });

  it('has no Confirm, and the card’s own sentence, when it would be refused', async () => {
    const message = 'This cannot be confirmed yet: a watch on this is still being set up.';
    const html = await drawn({
      wouldRefuse: 'watch_lookup_pending',
      message,
      change: createChange({ wouldStore: null }),
    });
    expect(button(html, c.confirm)).toBeNull();
    expect(button(html, c.lookAgain)).not.toBeNull();
    expect(html).toContain(message);
  });

  it('keeps both buttons off while a confirmation is open', async () => {
    const html = await drawn({}, () => {});
    expect(button(html, c.confirm)).toMatch(/disabled/);
    expect(button(html, c.dismiss)).toMatch(/disabled/);
    expect(textOf(html)).toContain(c.confirming);
  });

  it('claims nothing of an old card once an answer was lost', async () => {
    const html = await drawn({}, (s) => s.last().refuse(refusal(0, 'network')));
    expect(button(html, c.confirm)).toBeNull();
    expect(html).toContain(c.answerLost);
    expect(html).not.toContain('Nothing has changed yet');
  });
});

describe('the list and the route (requirement 13)', () => {
  it('lists each conversation with a button to open it and one, named, to delete it', async () => {
    const server = new FakeServer();
    const list = new ListController(server.deps);
    void list.load();
    const preview = 'a <i>widget</i>';
    await server
      .last()
      .answer({ items: [{ id: 3, createdAt: '2026-12-22T10:00:00.000Z', preview }], next: null });
    const html = draw(<ConversationList controller={list} onOpen={nothing} />);
    expect(html).not.toContain('<i>');
    expect(textOf(html)).toContain(preview);
    expect(html).toContain('aria-label="Delete the conversation: a &lt;i&gt;widget&lt;/i&gt;"');
  });

  it('has an address for the list and for each conversation', () => {
    expect(viewFromHash('#/chat')).toEqual({ name: 'chat', id: null });
    expect(viewFromHash('#/chat/12')).toEqual({ name: 'chat', id: 12 });
    for (const bad of ['#/chat/', '#/chat/0', '#/chat/x', '#/chat/-1', '#/chat/1.5']) {
      expect(viewFromHash(bad)).toEqual({ name: 'chat', id: null });
    }
    expect(hashOf({ name: 'chat', id: null })).toBe('#/chat');
    expect(hashOf({ name: 'chat', id: 12 })).toBe('#/chat/12');
  });
});
