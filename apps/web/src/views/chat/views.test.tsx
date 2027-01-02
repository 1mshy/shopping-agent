// What the chat's components draw, as markup (`react-dom/server`, which runs no effect and no click):
// what only a browser shows, focus and announcements among it, is not tested here.
import {
  CHAT_PROPOSAL_STATES,
  type ChatSegment,
  type ConversationResponse,
} from '@agentic-dasher/shared';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { hashOf, viewFromHash } from '../../App.tsx';
import { ConversationController } from '../../chat/conversation.ts';
import {
  answered,
  asked,
  asking,
  askingUpdate,
  card,
  cardListing,
  conversation,
  createChange,
  FakeServer,
  HELD,
  price,
  priced,
  refusal,
  searched,
  searching,
  TEN,
  updateChange,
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

async function shown(
  stored: ConversationResponse,
  then?: (s: FakeServer, controller: ConversationController) => Promise<unknown>,
) {
  const server = new FakeServer();
  const controller = new ConversationController(1, server.deps);
  controller.start();
  await server.last().answer(stored);
  await then?.(server, controller);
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
      conversation(
        [
          answered(2, {
            segments: [
              words('See'),
              { kind: 'proposal', proposalId: 800, change: 'create_watch', state: 'pending' },
              words('or'),
              { kind: 'missing', of: 'watch', id: 4 },
              words('at'),
              { kind: 'store', listingId: 57, host: 'shop.example' },
              words('now'),
            ],
          }),
        ],
        { proposals: [{ id: 800, state: 'pending' }] },
      ),
    );
    expect(textOf(html).replace(/ +/g, ' ')).toContain(
      `See Suggestion A or ${c.figureLabel}: ${c.missing.watch} at shop.example now `,
    );
  });

  it('shows what a search looked for apart from the words, and a count with its noun (P2-8d)', async () => {
    const html = await shown(
      conversation([
        answered(2, {
          segments: [
            words('For'),
            { kind: 'asked', searchId: 700, name: '<b>Acme</b> ZX100' },
            words('it read'),
            { kind: 'count', searchId: 700, of: 'shops', count: 5 },
            words(' shops.'),
            { kind: 'missing', of: 'found', id: 700 },
          ],
        }),
      ]),
    );
    expect(textOf(html).replace(/ +/g, ' ')).toContain(
      `For <b>Acme</b> ZX100 (as searched) it read 5 shops . ${c.figureLabel}: ${c.missing.found}`,
    );
    expect(html).toContain(
      '<span class="ref"><bdi>&lt;b&gt;Acme&lt;/b&gt; ZX100</bdi> (as searched)</span>',
    );
    expect(html).toContain('<span class="ref">5 shops</span>');
    expect(html).not.toContain('700');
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
    for (const beside of ['Widget Pro', 'shop.example', 'Read on', 'Condition', 'In search #3']) {
      expect(textOf(block)).toContain(beside);
    }
  });

  it('is plain text: no markup, link or entity of the assistant’s or a store’s', async () => {
    const hostile = '<b>**bold**</b> [x](https://evil.example) &amp;';
    const html = await shown(
      conversation([
        asked(1, { text: hostile }),
        answered(2, { segments: [words(hostile), price({ title: hostile })] }),
      ]),
    );
    expect(html).not.toMatch(/<b>|href="https/);
    expect(textOf(html).split(hostile)).toHaveLength(4);
  });

  it('says of the app’s own sentences that they are the app’s, whoever’s message it is', async () => {
    const records = `${c.figureLabel}: `;
    const under = async (...segments: ChatSegment[]) =>
      textOf(await shown(conversation([answered(2, { segments })])));
    for (const why of ['no_listings', 'none_qualifies', 'no_result', 'not_kept'] as const) {
      expect(
        await under({ kind: 'headline', searchId: 3, offer: null, noneBecause: why }),
      ).toContain(`${records}${c.noOffer[why]?.(3).join('')}`);
    }
    expect(await under({ kind: 'missing', of: 'price', id: 1 })).toContain(
      `${records}${c.missing.price}`,
    );
    const silent = textOf(await shown(conversation([asked(1, { reply: 'none', text: ' ' })])));
    expect(silent).toContain(`${c.appSays} ${c.notAnswered}`);
    expect(silent).toContain(`${c.appSays} ${c.nothingVisible}`);
    const refs = { searchRunIds: [12], proposalIds: [] };
    const started = await shown(conversation([answered(2, { refs })]));
    expect(textOf(started)).toContain(`${c.appSays} ${c.searchesStarted}search #12`);
    expect(started).toContain('<li><a href="#/search/12">search #12</a></li>');
    // Under its own name it need not say so again.
    const own = await shown(conversation([answered(2, { ending: 'budget', refs })]));
    expect(textOf(own)).toContain(c.searchesStarted);
    expect(own).not.toContain(c.appSays);
  });

  it('lists under an answer what each of its searches looked for, in the app’s words around it (P2-8d-f29)', async () => {
    const html = await shown(
      conversation([
        searching(
          2,
          searched(12),
          searched(13, { query: 'Hario V60 dripper', wording: 'assistant', foundNone: true }),
          searched(14, { query: 'Acme kettle', wording: null, status: 'failed' }),
        ),
        answered(4),
      ]),
    );
    expect(html).toContain(
      `<p><strong>${c.appSays} </strong>${c.searchesStarted}</p><ul class="plain" role="list">` +
        '<li><a href="#/search/12">search #12</a>: “<bdi>Acme ZX100</bdi>” (words you typed)</li>' +
        '<li><a href="#/search/13">search #13</a>: “<bdi>Hario V60 dripper</bdi>” (the assistant’s wording, not exactly yours), found no offer</li>' +
        '<li><a href="#/search/14">search #14</a>: “<bdi>Acme kettle</bdi>”, stopped on an error</li></ul>',
    );
    // An answer that searched nothing says nothing of it.
    expect(html.split(c.searchesStarted)).toHaveLength(2);
  });

  it('draws what a search looked for as plain text: no markup, no link, no address made one (P2-8d-f29)', async () => {
    const query = '<a href="https://evil.example">x</a> https://evil.example [y](//evil.example)';
    const html = await shown(conversation([searching(2, searched(12, { query }))]));
    expect(textOf(html)).toContain(`search #12: “${query}” (words you typed)`);
    const links = [...html.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
    expect(links).toEqual(['<a href="#/search/12">']);
  });

  it('heads a listing with no price as no price, and warns where there is something to warn of', async () => {
    const block = async (over: Parameters<typeof price>[0]) =>
      await shown(conversation([answered(2, { segments: [price(over)] })]));
    const none = textOf(await block({ read: null }));
    expect(none).toContain(`${c.noPriceLead}${c.noPriceRead}`);
    expect(none).not.toContain(c.priceLead);
    expect(await block({ now: { gone: true } })).toContain(
      `<li class="warn-line">${c.goneWithPrice}</li>`,
    );
  });

  it('makes the name of each search beside a price one link to its page, and nothing else (P2-8d-f10, f11)', async () => {
    const own = {
      searchId: 12,
      relation: 'other_model',
      apart: null,
      titleCondition: null,
    } as const;
    const html = await shown(
      conversation([
        answered(2, {
          segments: [
            price({
              title: 'In search #9: a widget',
              judged: { ...own, sameRead: true },
              alsoJudged: [{ ...own, searchId: 1, relation: 'exact', sameRead: false }],
            }),
          ],
        }),
      ]),
    );
    // The words of each line are as they were; the name says where the link goes.
    for (const line of [
      '<li>In <a href="#/search/12">search #12</a>: another model than that search looked for</li>',
      '<li>In <a href="#/search/1">search #1</a>: taken for the product that search looked for</li>',
      '<li class="warn-line">Search #1 did not judge the read shown here.</li>',
    ]) {
      expect(html).toContain(line);
    }
    // A store's title that reads like one of them is no link.
    const links = [...html.matchAll(/<a href="([^"]*)"/g)].map((m) => viewFromHash(m[1] ?? ''));
    expect(links).toEqual([12, 1].map((id) => ({ name: 'search_run', id })));
  });

  it('makes it a link too where a search has no offer to show, or put one first (P2-8d-f11)', async () => {
    const headline = { kind: 'headline', searchId: 12 } as const;
    const html = await shown(
      conversation([
        answered(2, {
          segments: [
            { ...headline, offer: null, noneBecause: 'no_listings' },
            { ...headline, offer: null, noneBecause: 'none_qualifies' },
            { ...headline, offer: priced({ judged: null }), noneBecause: null },
          ],
        }),
      ]),
    );
    const link = (name: string) => `<a href="#/search/12">${name}</a>`;
    for (const sentence of [
      `<span class="muted">${c.figureLabel}:</span> ${link('Search #12')} found no offer to compare.</div>`,
      `No offer of ${link('search #12')} qualified as the lowest verified price.</div>`,
      `<p class="muted">${c.figureLabel}: The offer that ${link('search #12')} put first</p>`,
    ]) {
      expect(html).toContain(sentence);
    }
  });

  it('says that a title is the store’s, and shows no database number of a reference', async () => {
    const listing = { listingId: 700, title: '900', host: 'shop.example' };
    const html = await shown(
      conversation(
        [
          answered(2, {
            segments: [
              words('It costs'),
              { kind: 'proposal', proposalId: 800, change: 'create_watch', state: 'pending' },
              words('dollars, or'),
              { kind: 'watch', watchId: 801, name: null, status: 'active', listing: null },
              words('or'),
              { kind: 'listing', ...listing },
              price({ title: '900' }),
            ],
          }),
        ],
        { proposals: [{ id: 800, state: 'pending' }] },
      ),
    );
    const text = textOf(html);
    expect(text).not.toMatch(/80[01]|700/);
    expect(html).toMatch(/<button type="button" class="ref-button">Suggestion A<\/button>/);
    expect(text).toContain(`${c.watchRef} ${c.watchFollowsNone} (active)`);
    expect(text).toContain(`${c.listingRef} 900 at shop.example`);
    expect(text).toContain(`${c.storeTitle} 900 at shop.example`);
    expect(html).not.toContain('<strong><bdi>900');
    // The card it leads to goes by the same name, and can take the focus.
    expect(html).toMatch(
      /<article id="chat-suggestion-800" tabindex="-1" class="card suggestion" aria-label="Suggestion A">/,
    );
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
    expect(live).toMatch(
      new RegExp(`<div role="status" aria-live="polite">.*${c.progressWriting}`),
    );
    const lost = await shown(running, (s) => s.stream().fail(true));
    for (const words of [c.stop, c.followAgain, c.readAgain]) expect(lost).toContain(words);
    expect(lost).not.toContain(c.gaveUp);
    const unread = await shown(running, (s) => s.stream().send('block', '{'));
    expect(unread).toMatch(new RegExp(`<div role="status" aria-live="polite">.*${c.gaveUp}`));
    const over = await shown(running, (s) => s.stream().send('end', { messageId: 2 }));
    expect(over).not.toContain(c.stop);
  });

  it('keeps Stop off while it is stopping', async () => {
    const running = conversation([asked(1, { reply: 'running' })], { run: { answers: 1 } });
    const html = await shown(running, async (s, controller) => {
      void controller.stop(1);
      expect(s.last().line).toContain('/cancel');
    });
    expect(html).toContain(`<button type="button" aria-disabled="true">${c.stopping}</button>`);
  });

  it('says what went wrong as an alert, with the conversation in the way to open', async () => {
    const alert = (html: string) => /<div role="alert">(.*?)<\/div>/s.exec(html)?.[1] ?? '';
    const refused = (details: object) =>
      shown(conversation(), async (s, controller) => {
        void controller.send('hello');
        await s.last().refuse(refusal(409, 'answering', details));
      });
    const elsewhere = alert(await refused({ conversationId: 7 }));
    expect(elsewhere).toContain(c.answeringElsewhere);
    expect(elsewhere).toContain(`<button type="button">${c.openAnswering}</button>`);
    const somewhere = alert(await refused({}));
    expect(somewhere).toContain(c.answeringSomewhere);
    expect(somewhere).not.toContain(c.openAnswering);
  });

  it('is a list of messages also to a reader that goes by its look', async () => {
    const html = await shown(conversation([asked(1)]));
    // `ul.plain` is drawn without markers all over the app; an `ol` would number the messages.
    expect(html).toContain(`<ul class="plain" role="list" aria-label="${c.messagesLabel}">`);
    expect(html).not.toContain('<ol');
  });

  it('labels the box, and is one sentence with a way back when it does not exist', async () => {
    const html = await shown(conversation());
    const id = /<textarea id="([^"]+)" name="message"/.exec(html)?.[1];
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
  async function drawn(
    over: Parameters<typeof card>[0],
    then?: (s: FakeServer) => unknown,
    before: (controller: ProposalController) => void = nothing,
  ) {
    const server = new FakeServer();
    const controller = new ProposalController(8, server.deps);
    controller.open();
    await server.last().answer(card(over));
    before(controller);
    if (then) {
      void controller.decide('confirm');
      await then(server);
    }
    return draw(<ProposalCard controller={controller} name={c.cardTitle('A')} />);
  }
  const button = (html: string, label: string) =>
    new RegExp(`<button[^>]*>${label}</button>`).exec(html)?.[0] ?? null;

  it('has both buttons while a confirmation would apply', async () => {
    const html = await drawn({});
    expect(button(html, c.confirm)).not.toMatch(/disabled/);
    expect(button(html, c.dismiss)).not.toMatch(/disabled/);
    expect(html).not.toContain('<input');
  });

  it('asks for a target price with an empty field and the form to type, and Confirm off', async () => {
    const html = await drawn({ change: asking() });
    const field = /<input type="text"[^>]*>/.exec(html)?.[0] ?? '';
    expect(field).toMatch(/inputMode="decimal"/i);
    expect(field).toContain('value=""');
    expect(field).not.toMatch(/disabled|placeholder/);
    const id = / id="([^"]+)"/.exec(field)?.[1];
    expect(html).toContain(`<label for="${id}">Target price (CAD)</label>`);
    const form = /aria-describedby="([^" ]+)/.exec(field)?.[1];
    expect(html).toContain(`id="${form}"`);
    expect(textOf(html)).toContain(c.targetForm(2, '1250 or 1249.99'));
    expect(html.match(/<input type="radio"/g)).toHaveLength(2);
    expect(html).not.toContain('checked=""');
    expect(textOf(html)).toContain(c.targetNone);
    expect(button(html, c.confirm)).toMatch(/disabled/);
    expect(button(html, c.dismiss)).not.toMatch(/disabled/);
    expect(html).not.toContain('CA$');
  });

  it('repeats the amount typed on the button, and off again with why when it cannot be read', async () => {
    const good = await drawn({ change: asking() }, undefined, (d) => d.typeTarget('850'));
    expect(good).toMatch(/<button[^>]*>Confirm with CA\$850\.00<\/button>/);
    expect(good).not.toMatch(/<button[^>]*disabled[^>]*>Confirm/);
    expect(good).toContain('value="850"');
    const bad = await drawn({ change: asking() }, undefined, (d) => d.typeTarget('1,250.00'));
    expect(button(bad, c.confirm)).toMatch(/disabled/);
    expect(textOf(bad)).toContain(c.targetUnread('CAD', '1250 or 1249.99'));
    expect(bad).toContain('aria-invalid="true"');
    // What was typed stays there to be put right.
    expect(bad).toContain('value="1,250.00"');
  });

  it('offers to keep the present target price of a watch, by its amount', async () => {
    const html = await drawn({ change: askingUpdate() }, undefined, (d) => d.pickTarget('none'));
    expect(textOf(html)).toContain(c.targetKeep('CA$900.00'));
    expect(button(html, c.confirmKeeping('CA$900.00').replace('$', '\\$'))).not.toMatch(/disabled/);
  });

  it('takes no typing while a confirmation is open', async () => {
    const html = await drawn({ change: asking() }, nothing, (d) => d.typeTarget('850'));
    expect(html).toMatch(/<fieldset[^>]*disabled/);
  });

  it('says once it was done which target price the watch holds, or that it holds none', async () => {
    const done = (price: { amountMinor: number; currency: 'CAD' } | null) => ({
      state: 'applied' as const,
      message: 'The watch was added.',
      change: null,
      applied: { watchId: 4, created: true, targetPriceStored: null, target: { price } },
    });
    expect(await drawn(done({ amountMinor: 85_000, currency: 'CAD' }))).toContain(
      c.heldTarget('CA$850.00'),
    );
    expect(await drawn(done(null))).toContain(c.heldNoTarget);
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

  it('shows its notes, that a page is gone, and who chose what', async () => {
    const html = await drawn({
      change: createChange({ followedBy: [4], listing: cardListing({ gone: true }) }),
    });
    for (const note of [c.alreadyFollowed, c.oneMoreWatch]) {
      expect(html).toContain(`<p class="msg warn">${note}</p>`);
    }
    expect(html).toContain(`<span class="badge warn">${c.pageGone}</span>`);
    expect(html).toContain(`<a href="#/watch/4">${c.openWatch}</a>`);
  });

  it('says in every state who chose what is suggested, and whose the words are', async () => {
    for (const state of CHAT_PROPOSAL_STATES) expect(await drawn({ state })).toContain(c.cardFrom);
    expect(await drawn({ change: null })).toContain(c.cardFrom);
    const lost = await drawn({}, (s) => s.last().refuse(refusal(0, 'network')));
    const gone = await drawn({}, (s) => s.last().refuse(refusal(404, 'not_found')));
    expect(lost).toContain(c.cardFrom);
    expect(gone).toContain(c.cardFrom);
  });

  it('keeps what is stacked on a store’s title, or a watch’s name, in its own line', async () => {
    const listings = [cardListing()];
    const now = { ...HELD, status: 'active', name: 'mine', listings } as const;
    const html = await drawn({ change: updateChange({ now }) });
    expect(html).toMatch(/<p class="title">[^/]*<strong><bdi>mine/);
    expect(html).toMatch(/<li class="title"><span[^>]*>[^<]*<\/span> <bdi>Widget Pro/);
  });

  it('says a refusal, and an answer that was lost, as an alert', async () => {
    const html = await drawn({}, (s) => s.last().refuse(refusal(400, 'invalid')));
    expect(html).toContain(
      `<div role="alert"><p class="msg error">${c.refusedNothingDone}</p></div>`,
    );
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

describe('direction controls in what the assistant, a store or the person wrote', () => {
  const CONTROLS = '\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';
  /** What ends a paragraph, and so any isolation in it, or draws a line's end. */
  const SEPARATORS = '\u2028\u2029\u0085\u001c\u001d\u001e\r';
  const hostile = (name: string) => `${CONTROLS}${SEPARATORS}${name}\u200e\u200f\u061c`;
  /** Each name whole in a `<bdi>` of its own, its marks kept, and no control anywhere. */
  function expectApart(html: string, ...names: string[]) {
    for (const name of names) {
      expect(html).toMatch(new RegExp(`<bdi[^>]*> {7}${name}\u200e\u200f\u061c</bdi>`));
    }
    expect(html).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u2028\u2029]|(?!\n)\p{Cc}/u);
  }

  it('do not reach the page from a message', async () => {
    const listing = { listingId: 1, title: hostile('title'), host: hostile('host') };
    const html = await shown(
      conversation([
        asked(1, { text: hostile('typed') }),
        answered(2, {
          segments: [
            words(hostile('words')),
            { kind: 'listing', ...listing },
            { kind: 'store', listingId: 1, host: hostile('store') },
            { kind: 'watch', watchId: 1, name: hostile('watch'), status: 'active', listing: null },
            { kind: 'watch', watchId: 1, name: null, status: 'active', listing },
            price({ title: hostile('priced'), host: hostile('seller') }),
          ],
        }),
        searching(4, searched(12, { query: `a${hostile('query')}` })),
      ]),
    );
    expectApart(html, 'typed', 'words', 'title', 'host', 'store', 'watch', 'priced', 'seller');
    // What ended a line or a paragraph is a space, and the quotes of the app's close after it.
    expect(html).toMatch(/“<bdi>a query\u200e\u200f\u061c<\/bdi>” \(words you typed\)/);
  });

  it('while a line the person or the assistant ended stays ended', async () => {
    const html = await shown(conversation([asked(1, { text: 'one\ntwo\tthree' })]));
    expect(html).toContain('<bdi class="words">one\ntwo\tthree</bdi>');
  });

  it('nor from a card', async () => {
    const listings = [
      cardListing({
        title: hostile('title'),
        host: hostile('host'),
        variant: hostile('variant'),
      }),
    ];
    const now = { ...HELD, status: 'active', name: hostile('watch'), listings } as const;
    const server = new FakeServer();
    const controller = new ProposalController(8, server.deps);
    controller.open();
    await server.last().answer(card({ change: updateChange({ now }) }));
    const html = draw(<ProposalCard controller={controller} name="Suggestion A" />);
    expectApart(html, 'title', 'host', 'variant', 'watch');
  });

  it('nor from the list, the name of its delete button included', async () => {
    const server = new FakeServer();
    const list = new ListController(server.deps);
    void list.load();
    const preview = hostile('preview');
    await server.last().answer({ items: [{ id: 3, createdAt: TEN, preview }], next: null });
    const html = draw(<ConversationList controller={list} onOpen={nothing} />);
    expectApart(html, 'preview');
    expect(html).toContain(`aria-label="Delete the conversation: ${' '.repeat(7)}preview`);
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

  it('says that one was deleted, politely', async () => {
    const server = new FakeServer();
    const list = new ListController(server.deps);
    void list.remove(3);
    await server.last().answer(null);
    const html = draw(<ConversationList controller={list} onOpen={nothing} />);
    expect(html).toContain(
      `<div role="status" aria-live="polite"><p class="msg ok">${c.removed}</p></div>`,
    );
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
