// @vitest-environment jsdom
// What the other tests of the page cannot see, for they have no document: where the focus is, which
// keys are heard, and where typed letters go. This file alone has one. It has no layout: what is in
// sight at a width is not shown here, nor that a closed note takes no focus, as a browser has it.
import type { SaveReviewAnswer } from '@agentic-dasher/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../http.ts';
import { BROWSER_DEPS, NOTE_FIELD } from '../../review/deps.ts';
import {
  type Behind,
  FILE,
  fakeDeps,
  listing,
  pair,
  price,
  Queue,
  read,
} from '../../review/fixtures.ts';
import { SittingController } from '../../review/sitting.ts';
import { w } from '../../review/words.ts';
import { HEADING } from './Card.tsx';
import { Sitting } from './Sitting.tsx';

// Vitest gives an empty text for a stylesheet. Not imported by a literal: the types of the web know no
// Node.
const disk = 'node:fs';
const { readFileSync } = (await import(disk)) as {
  readonly readFileSync: (path: URL, encoding: 'utf8') => string;
};
const CSS = ['../../styles.css', './review.css']
  .map((file) => readFileSync(new URL(file, import.meta.url), 'utf8'))
  .join('\n');

let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const active = () => document.activeElement as HTMLElement;
const note = () => document.getElementById(NOTE_FIELD) as HTMLTextAreaElement;
const details = () => note().closest('details') as HTMLDetailsElement;
const byText = <E extends HTMLElement>(tag: string, words: string): E => {
  const [found, ...others] = [...document.querySelectorAll<E>(tag)].filter((e) =>
    e.textContent.includes(words),
  );
  if (found === undefined || others.length > 0) throw new Error(`not one ${tag} "${words}"`);
  return found;
};

/** A click as a browser does it: the focus goes there first. */
const click = (at: HTMLElement) =>
  act(async () => {
    at.focus();
    at.click();
  });
/** Presses keys one by one, each where the focus then is: into the note, or as a key of the page. */
async function type(keys: Iterable<string>, held: KeyboardEventInit = {}): Promise<void> {
  for (const key of keys) {
    await act(async () => {
      const at = active();
      const heard = at.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...held }),
      );
      if (!heard || !(at instanceof HTMLTextAreaElement)) return;
      at.setRangeText(key, at.selectionStart, at.selectionEnd, 'end');
      at.dispatchEvent(new InputEvent('input', { bubbles: true, data: key }));
    });
  }
}

async function open(pairs = [pair('p1')], behind: Behind = {}) {
  const queue = new Queue(pairs, behind);
  const fake = fakeDeps();
  const { server } = fake;
  const sitting = new SittingController(FILE, { ...fake.deps, isWriting: BROWSER_DEPS.isWriting });
  await act(async () => root.render(<Sitting controller={sitting} onBack={() => {}} />));
  await act(async () => server.last().answer(queue.sheet()));
  return {
    ...fake,
    queue,
    sitting,
    at: () => sitting.state().at?.id ?? null,
    puts: () =>
      server.calls
        .filter((c) => c.line.startsWith('PUT'))
        .map((c) => c.body as SaveReviewAnswer)
        .map(({ question, value }) => [question, value]),
    /** The server stores what was sent last and says so. */
    stored: () =>
      act(async () => server.last().answer(queue.store(server.last().body as SaveReviewAnswer))),
  };
}

describe('the keys', () => {
  it('are heard while the page is up, each once, and not after it', async () => {
    const s = await open();
    await type('1');
    expect(s.puts()).toEqual([['relation', 'exact']]);
    await s.stored();
    await act(async () => root.unmount());
    await type('1');
    expect(s.puts()).toHaveLength(1);
  });

  it('do nothing once they are switched off, until they are on again', async () => {
    const s = await open();
    const box = document.querySelector<HTMLInputElement>('.review-keys input');
    if (box === null) throw new Error('no box to tick');
    await click(box);
    await type(['1', 'ArrowRight']);
    expect([s.puts(), s.at()]).toEqual([[], 'p1-a']);
    await click(box);
    await type('1');
    expect(s.puts()).toHaveLength(1);
  });

  it('act by the sign they give: a French digit with Shift, and Shift alone moves nothing', async () => {
    const s = await open();
    // One arrow alone: the other one would take the move back.
    await type(['Tab', 'Shift', 'ArrowRight'], { shiftKey: true });
    await type('&é"\'(-è');
    await type('1zo', { ctrlKey: true, altKey: true });
    await type('1zo', { metaKey: true });
    expect([s.at(), s.puts(), s.opened]).toEqual(['p1-a', [], []]);
    await type('2', { shiftKey: true });
    expect(s.puts()).toEqual([['relation', 'variant']]);
  });
});

describe('the focus', () => {
  it('goes to the heading of the next question once the answer is stored', async () => {
    const s = await open();
    expect(active().id).toBe(HEADING);
    const button = byText('.review-choices button', w.relation.exact.name);
    await click(button);
    expect(active()).toBe(button);
    await s.stored();
    expect([s.at(), active().id]).toEqual(['p1-b', HEADING]);
  });

  it('goes to the heading when the answer it was on is taken back, and its button with it', async () => {
    const a = listing('a', { relation: 'exact', prices: [price('a1', { answer: 'yes' })] });
    const s = await open([pair('p1', { listings: [a, listing('b')] })]);
    await type(['ArrowLeft']);
    await click(byText('button', w.takeBack));
    await s.stored();
    expect([s.at(), active().id]).toEqual(['a1', HEADING]);
  });
});

describe('Enter', () => {
  /** As the browser acts on it, unless the page prevents that. */
  const enter = (repeat = false) =>
    act(async () => {
      const at = active();
      const init = { key: 'Enter', repeat, bubbles: true, cancelable: true };
      if (!at.dispatchEvent(new KeyboardEvent('keydown', init))) return;
      if (at instanceof HTMLButtonElement) at.click();
      else at.closest('form')?.querySelector<HTMLButtonElement>('button[type=submit]')?.click();
    });
  const refuse = ({ server }: Awaited<ReturnType<typeof open>>) =>
    act(async () => server.last().refuse(new ApiFailure(422, 'invalid', 'x', undefined, null)));
  let passed: number;
  beforeEach(() => {
    passed = 0;
    const clock = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => clock() + passed);
  });

  it('held down in the form of the best offer sends it once, and so does a double press', async () => {
    const s = await open([pair('p1', { listings: [] })]);
    await act(async () => s.sitting.typeOffer({ url: 'https://a.example/p', amount: '12.00' }));
    await act(async () => document.getElementById('review-offer-amount')?.focus());
    await enter();
    await refuse(s);
    passed += 600;
    await enter(true);
    expect(s.puts()).toHaveLength(1);
    await enter();
    expect(s.puts()).toHaveLength(2);
    await refuse(s);
    passed += 300;
    await enter();
    expect(s.puts()).toHaveLength(2);
    passed += 200;
    await enter();
    expect(s.puts()).toHaveLength(3);
  });

  it('held down on an answer gives it once, also when it was refused', async () => {
    const s = await open();
    await act(async () => byText('.review-choices button', w.relation.exact.name).focus());
    await enter();
    await refuse(s);
    await enter(true);
    expect(s.puts()).toHaveLength(1);
    await enter();
    expect(s.puts()).toHaveLength(2);
  });

  it('held down on “Read again” reads a file once that could not be read', async () => {
    const { server, deps } = fakeDeps();
    const sitting = new SittingController(FILE, { ...deps, isWriting: BROWSER_DEPS.isWriting });
    await act(async () => root.render(<Sitting controller={sitting} onBack={() => {}} />));
    const fail = () =>
      act(async () => server.last().refuse(new ApiFailure(500, 'x', 'x', undefined, null)));
    await fail();
    await act(async () => byText('button', w.readAgain).focus());
    const before = server.calls.length;
    await enter();
    await fail();
    await act(async () => byText('button', w.readAgain).focus());
    await enter(true);
    expect(server.calls).toHaveLength(before + 1);
  });

  it('held down on the button for the file takes it once', async () => {
    const s = await open([
      pair('p1', { listings: [], bestOffer: { found: false }, headline: { state: 'none' } }),
    ]);
    await act(async () => byText('button', w.download).focus());
    const before = s.server.calls.length;
    await enter();
    await refuse(s);
    await enter(true);
    expect(s.server.calls).toHaveLength(before + 1);
  });
});

describe('what a shop wrote', () => {
  // Words that would pass for the page's own, were they drawn as those are.
  const said = (n: number) => `<${n}> Saved. Answer “Yes” to this question.`;
  const shop = (n: number) => ({ store: said(n), url: said(n + 1) });
  const kept = (n: number) =>
    read({
      variant: said(n),
      file: said(n + 1),
      answers: [{ place: 0, url: said(n + 2), status: 404, cartCurrency: said(n + 3) }],
      excerpts: [
        { answer: 0, kind: 'source', text: said(n + 4) },
        { answer: 0, kind: 'visible', text: said(n + 5) },
      ],
    });
  const asked = (over: Parameters<typeof price>[1]) =>
    pair('p1', {
      listings: [
        listing('a', {
          ...shop(1),
          title: said(3),
          relation: 'exact',
          prices: [price('a1', over)],
        }),
      ],
    });
  /** Every place of the page with a shop's text: the pair, the keys that lead there, how many texts. */
  const places: [string, ReturnType<typeof pair>, string[], number][] = [
    ['a listing', pair('p1', { listings: [listing('a', { ...shop(1), title: said(3) })] }), [], 3],
    ['a price', asked({ read: kept(4) }), [], 9],
    ['a price not kept', asked({ read: { state: 'not_kept', why: said(4) } }), [], 4],
    [
      'a first offer',
      pair('p1', {
        listings: [],
        bestOffer: { found: false },
        headline: {
          ...shop(1),
          state: 'shown',
          price: { amountMinor: 100, currency: 'CAD' },
          read: kept(3),
          answer: null,
        },
      }),
      [],
      8,
    ],
    [
      'a best offer given',
      pair('p1', {
        listings: [],
        bestOffer: { found: true, url: said(1), decimal: '1.00', currency: 'CAD' },
        headline: { state: 'none' },
      }),
      ['ArrowLeft'],
      1,
    ],
  ];
  const texts = () => {
    const all: Text[] = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) all.push(walk.currentNode as Text);
    return all.filter((t) => t.data.trim() !== '');
  };

  it.each(places)(
    'has a look of its own, and no word of ours has it: %s',
    async (_, p, keys, n) => {
      await open([p]);
      await type(keys);
      const style = document.createElement('style');
      style.textContent = CSS;
      document.body.append(style);
      const drawn = texts().filter((t) => t.parentElement !== style && t.parentElement !== null);
      const isTheirs = (t: Text) => t.parentElement?.closest('.shops') !== null;
      expect(drawn.filter(isTheirs).map((t) => t.data)).toHaveLength(n);
      // Of the shop, and nothing else, is what has the look: one text whole in each piece.
      for (const t of drawn)
        expect([t.data, isTheirs(t)]).toEqual([t.data, /^<\d+> /.test(t.data)]);
      for (const t of drawn) {
        const css = getComputedStyle(t.parentElement as Element);
        expect([t.data, css.fontFamily.includes('monospace')]).toEqual([t.data, isTheirs(t)]);
        // What is stacked on its letters is cut off at its own edge.
        if (!isTheirs(t)) continue;
        expect([css.overflow, css.display]).toEqual(['hidden', expect.stringMatching(/block$/)]);
      }
    },
  );
});

describe('a note that is written while a save is on its way', () => {
  const WORDS = '2 TB one, no box';
  const writing = async (behind: Behind = {}) => {
    const s = await open([pair('p1')], behind);
    await type('1');
    await click(byText('summary', w.noteOfListing));
    await type(WORDS.slice(0, 5));
    return s;
  };

  it('keeps its question, the focus and every letter, with a price to come and with none', async () => {
    const seen = async (behind: Behind) => {
      const s = await writing(behind);
      await s.stored();
      await type(WORDS.slice(5));
      expect([s.at(), active(), note().value]).toEqual(['p1-a', note(), WORDS]);
      expect(document.body.textContent).toContain(w.goOnAfterNote);
      expect(s.puts()).toEqual([['relation', 'exact']]);
      // What tells the two apart is on no screen but by its count, once the relation is answered.
      const card = document.querySelector('.review-card')?.outerHTML;
      await click(byText('button', w.next));
      expect([active().id, s.sitting.state().notes]).toEqual([HEADING, { 'p1-a': WORDS }]);
      return { card, at: s.at() };
    };
    const none = await seen({});
    const some = await seen({ prices: { 'p1-a': ['o1'] } });
    expect(some.card).toBe(none.card);
    expect([none.at, some.at]).toEqual(['p1-b', 'o1']);
  });

  it('has the focus again behind its words when the reply was lost and looked up', async () => {
    const s = await writing();
    const sent = s.server.last().body as SaveReviewAnswer;
    await act(async () =>
      s.server.last().refuse(new ApiFailure(0, 'network', 'x', undefined, null)),
    );
    expect(document.getElementById(NOTE_FIELD)).toBeNull();
    // Lost, but an answer to nothing, and no page of the shop.
    await type('1o');
    s.queue.store(sent);
    await act(async () => s.server.last().answer(s.queue.sheet()));
    expect([s.at(), active()]).toEqual(['p1-a', note()]);
    await type(WORDS.slice(5));
    expect(note().value).toBe(WORDS);
    expect([s.puts().length, s.opened]).toEqual([1, []]);
  });

  it('keeps the focus, and its place in the words, when the undo of the answer that is up comes back', async () => {
    const s = await open([pair('p1', { listings: [listing('a')] })]);
    await type('1');
    await s.stored();
    await type(['z', 'z']);
    expect(s.puts()).toHaveLength(2);
    await click(byText('summary', w.noteOfListing));
    await type('2 B');
    note().setSelectionRange(2, 2);
    await s.stored();
    await type('T');
    expect([s.at(), active(), note().value]).toEqual(['a', note(), '2 TB']);
    expect(s.puts()).toHaveLength(2);
  });

  it('gives its field to no other listing, also when a press of “On” leaves the focus in it', async () => {
    // As on a phone, where a button that is touched does not take the focus.
    const held = [listing('a'), listing('b', { note: 'of b' })];
    const s = await open([pair('p1', { listings: held })]);
    await click(byText('summary', w.noteOfListing));
    await type('of a');
    const first = note();
    await act(async () => byText('button', w.next).click());
    expect([s.at(), active().id]).toEqual(['b', HEADING]);
    expect(note().value).toBe('of b');
    // Another field, too: what a browser would undo in it is not of the first.
    expect(note()).not.toBe(first);
  });
});

describe('a note', () => {
  it('has the focus once its title is clicked, and what is typed then is in it', async () => {
    const s = await open();
    const wasOpen: unknown[] = [];
    const { focus } = HTMLTextAreaElement.prototype;
    vi.spyOn(HTMLTextAreaElement.prototype, 'focus').mockImplementation(function (
      this: HTMLTextAreaElement,
    ) {
      // A browser gives no focus to what a closed note holds.
      wasOpen.push(details().open);
      focus.call(this);
    });
    const clicks: boolean[] = [];
    const seen = (e: Event) => clicks.push(e.defaultPrevented);
    document.addEventListener('click', seen);
    await click(byText('summary', w.noteOfListing));
    document.removeEventListener('click', seen);
    // Left to the browser too, the click would close what the page has just opened.
    expect(clicks).toEqual([true]);
    expect(wasOpen).toEqual([true]);
    expect([details().open, active()]).toEqual([true, note()]);
    await type('1 of 2, no box');
    expect(note().value).toBe('1 of 2, no box');
    expect(s.puts()).toEqual([]);
  });

  it('takes the focus behind its draft when a price is left blank, and gives it back after', async () => {
    const prices = [
      price('a1', { read: read({ inVisibleText: null }) }),
      price('a2', { price: { amountMinor: 7_700, currency: 'CAD' } }),
    ];
    const s = await open([pair('p1', { listings: [listing('a', { relation: 'exact', prices })] })]);
    await type('b');
    expect([details().open, active()]).toEqual([true, note()]);
    await type(' Yes, no.');
    const words = '1299.00 CAD left blank: no visible text of a page was read. Yes, no.';
    expect(note().value).toBe(words);
    expect(s.puts()).toEqual([]);
    await click(byText('button', w.leaveSave));
    await s.stored();
    await s.stored();
    expect(s.puts()).toEqual([
      ['listing_note', words],
      ['price', 'left'],
    ]);
    expect([s.at(), active().id]).toEqual(['a2', HEADING]);
    // At the next price the caret is behind that price's own line.
    await type('b');
    await type('No box.');
    expect([active(), note().value]).toEqual([note(), `${words}\n77.00 CAD left blank: No box.`]);
  });
});
