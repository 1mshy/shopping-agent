// The review queue as it is drawn, and its buttons. That a browser moves the focus, hands over a file
// and hears the keys is not shown here.
import type { ReviewPair, ReviewSheet, SaveReviewAnswer } from '@agentic-dasher/shared';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { refusal } from '../../chat/fixtures.ts';
import { FilesController } from '../../review/files.ts';
import {
  type Behind,
  FILE,
  fakeDeps,
  listing,
  pair,
  price,
  Queue,
  READ_AT,
  read,
  sheet,
} from '../../review/fixtures.ts';
import { SittingController } from '../../review/sitting.ts';
import { w } from '../../review/words.ts';
import { Card } from './Card.tsx';
import { FileBox } from './FileBox.tsx';
import { FileList } from './FileList.tsx';
import { act, Sitting } from './Sitting.tsx';

type Element = ReactElement<Record<string, unknown>>;
/** Every element drawn, its components called: those used here have no hook. */
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== 'object' || node === null || !('props' in node)) return [];
  const element = node as Element;
  const { type, props } = element;
  const inside =
    typeof type === 'function' ? (type as (p: object) => ReactNode)(props) : props.children;
  return [element, ...elements(inside as ReactNode)];
}
const text = (node: ReactNode) =>
  renderToStaticMarkup(node)
    .replace(/<[^>]+>/g, ' ')
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"')
    .replace(/\s+/g, ' ')
    .trim();

/** Presses the one button among these that says so. */
function click(drawn: readonly Element[], is: (said: string) => boolean): void {
  const [button, ...others] = drawn.filter((e) => e.type === 'button' && is(text(e)));
  if (button === undefined || others.length > 0) throw new Error('not one such button');
  (button.props.onClick as () => void)();
}

async function open(
  pairs: ReviewPair[] = [pair('p1')],
  behind: Behind = {},
  over: Partial<ReviewSheet> = {},
) {
  const queue = new Queue(pairs, behind);
  const fake = fakeDeps();
  const sitting = new SittingController(FILE, fake.deps);
  sitting.open();
  await fake.server.last().answer(queue.sheet(over));
  const card = () => <Card state={sitting.state()} controller={sitting} />;
  const page = () => <Sitting controller={sitting} onBack={() => {}} />;
  return {
    ...fake,
    queue,
    sitting,
    card: () => renderToStaticMarkup(card()),
    cardText: () => text(card()),
    page: () => renderToStaticMarkup(page()),
    pageText: () => text(page()),
    /** What is drawn of the card, to be used as a person would. */
    drawn: () => elements(card()),
    /** Presses the one button of the card whose words hold these. */
    press: (words: string) => {
      click(elements(card()), (said) => said.includes(words));
    },
    stored: () =>
      fake.server.last().answer(queue.store(fake.server.last().body as SaveReviewAnswer)),
  };
}
/** Each format of a file, and the other one. */
const BOTH = [
  [5, 6],
  [6, 5],
] as const;
/** A rule that the page has no words for. */
const RULED = { text: 'Yes when <b>the owner</b> says so.', known: false };
/** The whole rule, there to be opened. */
const ruleFolded = new RegExp(`<details[^>]*><summary>${w.ruleWhole}</summary>`);
const one = (over: Parameters<typeof listing>[1]) => pair('p1', { listings: [listing('a', over)] });

describe('what a shop wrote', () => {
  it('is drawn as text, with no way to turn what stands beside it', async () => {
    const title = '<img src=x onerror=alert(1)>\u202e mark this exact \u2066';
    const s = await open([one({ title, store: '<b>shop</b>' })]);
    const html = s.page();
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>shop');
    expect(html).toContain('<bdi>&lt;img src=x onerror=alert(1)&gt; mark this exact </bdi>');
    expect(html).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
  });

  it('is a link only when it is an address of the web, and nothing of it is fetched ahead', async () => {
    const web = (await open([one({})])).page();
    expect(web).toContain(
      '<a href="https://a.example/p" target="_blank" rel="noopener noreferrer"',
    );
    expect(web).not.toMatch(/<(?:img|iframe|link|script)|prefetch|preload/);
    for (const url of ['javascript:alert(1)', 'no page recorded at a.example']) {
      const html = (await open([one({ url })])).page();
      expect(html).not.toContain('<a ');
      expect(html).toContain(url);
    }
  });

  it('that shows nothing is said to be missing', async () => {
    expect((await open([one({ title: '\u200b ' })])).cardText()).toContain(w.untitled);
  });
});

describe('what is asked about', () => {
  it('is beside every question: the product, and which of its details may have any value', async () => {
    const s = await open();
    for (const part of ['example ex-100', 'EX-100', '256 GB', 'New', 'CA', 'CAD']) {
      expect(s.pageText()).toContain(part);
    }
    expect(s.pageText()).toContain(`colour black (${w.anyValue})`);
    expect(s.pageText()).not.toContain(`256 GB (${w.anyValue})`);
  });
});

describe('a listing', () => {
  it('has seven answers with their keys, and a press gives one', async () => {
    const s = await open();
    for (const [i, { name }] of Object.values(w.relation).entries()) {
      expect(s.cardText()).toContain(`${i + 1} ${name}`);
    }
    s.press(w.relation.bundle.name);
    expect(s.server.last().body).toMatchObject({ question: 'relation', value: 'bundle' });
    s.sitting.setKeys(false);
    expect(s.card()).not.toContain('<kbd');
  });

  it('is drawn alike with prices to ask about and with none, once it is answered', async () => {
    const drawn = async (prices: ReturnType<typeof price>[]) => {
      const s = await open([
        pair('p1', { listings: [listing('a', { relation: 'exact', prices }), listing('b')] }),
      ]);
      while (s.sitting.state().at?.id !== 'a') s.sitting.back();
      const locked = s.card();
      s.sitting.change();
      return [locked, s.card()];
    };
    expect(await drawn([])).toEqual(await drawn([price('a1')]));
  });

  it('is not said to have prices to come, nor a product a first offer', async () => {
    const s = await open([pair('p1')], { prices: { 'p1-a': ['o1'] }, headlines: { p1: true } });
    const before = s.pageText();
    expect(before).toContain(w.progress.relations(0, 2));
    expect(before).toContain(w.progress.prices(0, 0));
    expect(before).toContain(w.progress.headlines(0, 0));
    const without = await open([pair('p1')]);
    expect(without.page()).toBe(s.page());
  });

  it('takes no other answer before the warning, and shows it with every answer', async () => {
    const s = await open([one({ relation: 'exact', prices: [] })]);
    s.sitting.back();
    expect(s.cardText()).toContain(w.settled);
    expect(s.cardText()).not.toContain(w.changeWarn);
    s.press(w.relation.variant.name);
    expect(s.server.calls).toHaveLength(1);
    s.press(w.change);
    expect(s.cardText()).toContain(w.changeWarn);
    s.press(w.relation.variant.name);
    expect(s.server.last().body).toMatchObject({ value: 'variant', was: 'exact' });
  });

  it('marks the answer given by words, not by colour alone', async () => {
    const s = await open([one({ relation: 'exact', prices: [] })]);
    s.sitting.back();
    expect(s.card()).toMatch(
      /<button[^>]*aria-pressed="true"[^>]*>(?:(?!<\/button>).)*your answer/,
    );
    expect(s.card().match(/aria-pressed="true"/g)).toHaveLength(1);
  });
});

describe('a price', () => {
  it('is shown with its currency, and with how old it is beside the question', async () => {
    const s = await open([one({ relation: 'exact', prices: [price('a1')] })]);
    expect(s.cardText()).toContain(w.priceAsk);
    expect(s.cardText()).toContain('CA$1,299.00');
    expect(s.cardText()).toContain('14 hours ago');
    s.press(w.verdict.unclear);
    expect(s.server.last().body).toMatchObject({ question: 'price', value: 'unclear' });
  });

  it('says beside the answers what it is judged by, in the format of the file alone', async () => {
    const pairs = [one({ relation: 'exact', prices: [price('a1', { read: null })] })];
    for (const [mine, other] of BOTH) {
      const s = await open(pairs, {}, { formatVersion: mine });
      expect(s.cardText()).toContain(w.priceRule[mine].join(' '));
      for (const words of w.priceRule[other]) expect(s.cardText()).not.toContain(words);
      expect(s.cardText()).not.toMatch(/[Ff]ormat/);
      expect(s.card()).toMatch(ruleFolded);
    }
  });

  it('is judged by the rule of the file itself when the page has no words for it', async () => {
    const s = await open([one({ relation: 'exact', prices: [price('a1')] })], {}, { rule: RULED });
    expect(s.cardText()).toContain(w.ruleOther);
    expect(s.card()).toContain('Yes when &lt;b&gt;the owner&lt;/b&gt; says so.');
    expect(s.card()).not.toMatch(ruleFolded);
    for (const words of [...w.priceRule[5], ...w.priceRule[6], w.unclearHint]) {
      expect(s.cardText()).not.toContain(words);
    }
    // It stands before the answers it is about.
    expect(s.cardText().indexOf(w.ruleOther)).toBeLessThan(s.cardText().indexOf('Y Yes'));
  });

  it('says when its age is not known', async () => {
    const s = await open([one({ relation: 'exact', prices: [price('a1', { observedAt: null })] })]);
    expect(s.cardText()).toContain(w.readUnknown);
  });
});

describe('a first offer', () => {
  const shown = async (over: Partial<ReviewSheet>) => {
    const s = await open([pair('p1', { listings: [] })], { headlines: { p1: true } }, over);
    s.press(w.offerNone);
    await s.stored();
    expect(s.cardText()).toContain(w.headlineAsk);
    return s;
  };

  it('says beside the answers what it is judged by, in the format of the file alone', async () => {
    for (const [mine, other] of BOTH) {
      const s = await shown({ formatVersion: mine });
      expect(s.cardText()).toContain(w.headlineRule[mine].join(' '));
      expect(s.cardText()).not.toContain(w.headlineRule[other][0]);
      expect(s.cardText()).not.toMatch(/[Ff]ormat/);
    }
  });

  it('is judged by the rule of the file itself when the page has no words for it', async () => {
    const s = await shown({ rule: RULED });
    expect(s.cardText()).toContain(w.ruleOther);
    expect(s.card()).toContain('Yes when &lt;b&gt;the owner&lt;/b&gt; says so.');
    for (const words of [...w.headlineRule[5], ...w.headlineRule[6], w.unclearHint]) {
      expect(s.cardText()).not.toContain(words);
    }
  });
});

describe('the rule of the file', () => {
  it('can be read whole at every question', async () => {
    const s = await open([pair('p1')], { prices: { 'p1-a': ['o1'] }, headlines: { p1: true } });
    const answers = {
      relation: w.relation.exact.name,
      price: w.verdict.yes,
      best: w.offerNone,
      // “Yes” would contradict the best offer, and the page stays at that.
      headline: w.verdict.no,
    };
    const seen: string[] = [];
    for (let at = s.sitting.state().at; at !== null && seen.length < 9; at = s.sitting.state().at) {
      expect(s.card()).toMatch(ruleFolded);
      expect(s.cardText()).toContain('Open the page.');
      seen.push(at.question);
      s.press(answers[at.question]);
      await s.stored();
    }
    expect(seen).toEqual(['relation', 'price', 'relation', 'best', 'headline']);
  });

  it('stands before the answers of a listing and a best offer too when it is another', async () => {
    const s = await open([pair('p1', { listings: [listing('a')] })], {}, { rule: RULED });
    const first = [w.relation.exact.name, w.offerUrl];
    for (const [i, answer] of first.entries()) {
      expect(s.cardText()).toContain(w.ruleOther);
      expect(s.cardText().indexOf(w.ruleOther)).toBeLessThan(s.cardText().indexOf(answer));
      if (i === 0) s.press(w.relation.exact.name);
      if (i === 0) await s.stored();
    }
  });
});

describe('the best offer', () => {
  const only = () => pair('p1', { listings: [] });

  it('says how to type the amount, and what is wrong with one typed another way', async () => {
    const s = await open([only()]);
    expect(s.cardText()).toContain(w.offerForm('1299.00'));
    s.sitting.typeOffer({ url: 'https://z.example/p', amount: '1.299,00' });
    await s.sitting.saveOffer();
    expect(s.card()).toContain('value="1.299,00"');
    expect(s.cardText()).toContain(w.offerProblem({ field: 'amount', why: 'form' }, '1299.00'));
    expect(s.card()).toContain('aria-invalid="true"');
  });

  it('can be that nobody sells it', async () => {
    const s = await open([only()]);
    s.press(w.offerNone);
    expect(s.server.last().body).toMatchObject({ question: 'best', value: { found: false } });
  });

  it('names no decimals for a currency that has none', async () => {
    const yen = { country: 'JP', currency: 'JPY', language: 'ja' } as const;
    const s = await open([{ ...only(), market: yen }]);
    expect(s.cardText()).toContain(w.offerForm('1299'));
  });
});

describe('a note', () => {
  type Open = Awaited<ReturnType<typeof open>>;
  const the = (s: Open, type: string) => {
    const note = s.drawn().filter((e) => e.props.className === 'review-note');
    const [found, ...others] = elements(note).filter((e) => e.type === type);
    if (found === undefined || others.length > 0) throw new Error(`not one ${type}`);
    return found.props;
  };
  const isOpen = (s: Open) => the(s, 'details').open;
  const type = (s: Open, value: string) =>
    (the(s, 'textarea').onChange as (e: object) => void)({ target: { value } });
  /** Clicks its title, as Enter and the space bar do too: whether its field was drawn at each focus. */
  const clickTitle = (s: Open): unknown[] => {
    const focused: unknown[] = [];
    const field = { focus: () => focused.push(isOpen(s)) };
    (the(s, 'summary').onClick as (e: object) => void)({
      preventDefault: () => {},
      currentTarget: { nextElementSibling: field },
    });
    return focused;
  };

  // Closed, it would give the focus back to the page, where the next letters are answers.
  for (const words of ['x', 'wrong words']) {
    it(`stays open when "${words}" was typed in it and taken out again`, async () => {
      const s = await open();
      expect(isOpen(s)).toBe(false);
      clickTitle(s);
      expect(isOpen(s)).toBe(true);
      type(s, words);
      type(s, '');
      expect(isOpen(s)).toBe(true);
      type(s, '2 TB one, no box');
      expect(isOpen(s)).toBe(true);
      expect(s.card()).toContain('>2 TB one, no box</textarea>');
      expect(s.server.calls).toHaveLength(1);
    });
  }

  it('stays open so too when it was opened by what it held', async () => {
    const s = await open([one({ note: 'the 2 GB one' })]);
    expect(isOpen(s)).toBe(true);
    expect(s.card()).toContain('>the 2 GB one</textarea>');
    type(s, '');
    void s.sitting.saveNote('listing_note', 'a');
    await s.stored();
    expect(isOpen(s)).toBe(true);
  });

  it('has the focus once it is opened, and not when it is closed', async () => {
    const s = await open();
    expect(clickTitle(s)).toEqual([true]);
    expect(clickTitle(s)).toEqual([]);
    expect(isOpen(s)).toBe(false);
  });

  it('is closed by the person with words in it too, which are kept', async () => {
    const s = await open();
    clickTitle(s);
    type(s, 'half');
    clickTitle(s);
    expect(isOpen(s)).toBe(false);
    expect(s.pageText()).toContain(w.notesUnsaved(1));
    clickTitle(s);
    expect(s.card()).toContain('>half</textarea>');
  });

  it('stays open at the prices of its listing, and is closed at the next one', async () => {
    const s = await open([pair('p1')], { prices: { 'p1-a': ['o1'] } });
    clickTitle(s);
    s.press(w.relation.exact.name);
    await s.stored();
    expect([s.sitting.state().at?.id, isOpen(s)]).toEqual(['o1', true]);
    s.press(w.verdict.yes);
    await s.stored();
    expect([s.sitting.state().at?.id, isOpen(s)]).toEqual(['p1-b', false]);
  });
});

describe('a save in question', () => {
  it('draws no answer to press until what is stored was read', async () => {
    const s = await open();
    s.press(w.relation.exact.name);
    await s.server.last().refuse(refusal(500, 'not_saved'));
    expect(s.cardText()).toContain(w.lookingUp);
    expect(s.cardText()).not.toContain(w.relation.exact.name);
    await s.server.last().refuse(refusal(500, 'failed'));
    expect(s.cardText()).toContain(w.stillUnknown);
    expect(s.cardText()).not.toContain(w.relation.exact.name);
    s.press(w.lookAgain);
    await s.server.last().answer(s.queue.sheet());
    expect(s.cardText()).toContain(w.relation.exact.name);
    expect(s.pageText()).toContain(w.notSaved);
  });

  it('shows the answer given elsewhere beside the person’s, and two ways on', async () => {
    const s = await open();
    s.press(w.relation.exact.name);
    s.queue.store({
      ...(s.server.last().body as SaveReviewAnswer),
      value: 'bundle',
    } as SaveReviewAnswer);
    await s.server.last().refuse(refusal(500, 'not_saved'));
    await s.server.last().answer(s.queue.sheet());
    expect(s.cardText()).toContain(`${w.conflictStored} ${w.relation.bundle.name}`);
    expect(s.cardText()).toContain(`${w.conflictMine} ${w.relation.exact.name}`);
    s.press(w.saveMine);
    expect(s.server.last().body).toMatchObject({ value: 'exact', was: 'bundle' });
  });
});

describe('the keys', () => {
  it('do what the buttons do', async () => {
    const s = await open([pair('p1')], { prices: { 'p1-a': ['o1'] } });
    act(s.sitting, { do: 'answer', value: 'exact' });
    await s.stored();
    expect(s.sitting.state().at?.id).toBe('o1');
    act(s.sitting, { do: 'back' });
    act(s.sitting, { do: 'change' });
    expect(s.sitting.state().unlocked).toBe(true);
    act(s.sitting, { do: 'on' });
    act(s.sitting, { do: 'open' });
    expect(s.opened).toEqual(['https://p1-a.example/p']);
    act(s.sitting, { do: 'undo' });
    expect(s.sitting.state()).toMatchObject({ undoing: true, at: { id: 'p1-a' } });
  });
});

describe('an answer given, when the file may have been taken', () => {
  it('says before a change of a price that the copy will not match', async () => {
    const a = listing('a', { relation: 'exact', prices: [price('a1', { answer: 'yes' })] });
    const s = await open([
      pair('p1', { listings: [a], bestOffer: { found: false }, headline: { state: 'none' } }),
    ]);
    while (s.sitting.state().at?.id !== 'a1') s.sitting.back();
    expect(s.cardText()).toContain(w.settled);
    s.press(w.change);
    expect(s.cardText()).toContain(w.changeTaken);
    // A price opened nothing.
    expect(s.cardText()).not.toContain(w.changeWarn);
    s.sitting.back();
    s.press(w.change);
    expect(s.cardText()).toContain(w.changeWarn);
    expect(s.cardText()).toContain(w.changeTaken);
  });
});

describe('a file that is not found', () => {
  it('is not said to be gone, and can be read again', async () => {
    const { server, deps } = fakeDeps();
    const sitting = new SittingController(FILE, deps);
    sitting.open();
    await server.last().refuse(refusal(404, 'not_found'));
    const page = text(<Sitting controller={sitting} onBack={() => {}} />);
    expect(page).toContain(w.notFound);
    expect(page).toContain(w.readAgain);
  });
});

describe('the end', () => {
  const wrong = pair('p1', {
    listings: [],
    bestOffer: { found: false },
    headline: {
      state: 'shown',
      store: 'h.example',
      url: 'https://h.example/',
      price: { amountMinor: 100, currency: 'CAD' },
      read: read(),
      answer: 'yes',
    },
  });

  it('says whether every question is answered', async () => {
    const done = await open([
      pair('p1', { listings: [], bestOffer: { found: false }, headline: { state: 'none' } }),
    ]);
    expect(done.cardText()).toContain(w.allDone);
    const s = await open([pair('p1', { listings: [] })]);
    s.sitting.on();
    expect(s.cardText()).toContain(w.someOpen);
    s.press(w.nextOpen);
    expect(s.sitting.state().at?.question).toBe('best');
  });

  it('names the products with two answers that cannot both be so', async () => {
    const s = await open([wrong]);
    expect(s.cardText()).toContain(w.contradictionsTitle);
    s.press('example ex-100');
    expect(s.sitting.state().at).toMatchObject({ question: 'best', id: 'p1' });
    expect(s.cardText()).toContain(w.contradiction);
  });
});

describe('the file with the answers', () => {
  it('is on no link and asked for by no drawing: only by the button', async () => {
    const s = await open();
    expect(s.page()).not.toContain('export');
    expect(s.server.calls).toHaveLength(1);
    const box = () => elements(FileBox({ state: s.sitting.state(), controller: s.sitting }));
    const press = (words: string) => click(box(), (said) => said === words);
    press(w.download);
    expect(s.server.calls).toHaveLength(1);
    expect(s.pageText()).toContain(w.unfinishedWarn);
    press(w.downloadUnfinished);
    expect(s.server.last().line).toMatch(/export\?unfinished=true$/);
  });

  it('is shown with what was changed, when it was first taken early, and what to keep', async () => {
    const s = await open();
    expect(s.pageText()).toContain(w.keepCopy);
    expect(s.pageText()).toContain(w.changed(0, 0));
    expect(s.pageText()).not.toContain('First downloaded');
    void s.sitting.load();
    await s.server.last().answer(s.queue.sheet({ unfinishedExportAt: READ_AT }));
    expect(s.pageText()).toContain('First downloaded with questions open');
  });
});

describe('the list', () => {
  const { pairs: _, ...entry } = sheet();
  const drawn = async (over: object) => {
    const { server, deps } = fakeDeps();
    const files = new FilesController(deps, () => {});
    files.open();
    await server.last().answer({ entries: [], damaged: [], unreadable: [], ...over });
    return text(<FileList controller={files} onOpen={() => {}} onBack={() => {}} />);
  };

  it('says how far each file is, and that the download is the copy to keep', async () => {
    const page = await drawn({ entries: [entry] });
    expect(page).toContain('dev-1');
    expect(page).toContain(w.split.dev);
    expect(page).toContain(w.progress.relations(0, 2));
    expect(page).toContain(w.keepCopy);
    expect(page).toContain(w.remove);
    // One with an answer has no button that would delete it.
    expect(await drawn({ entries: [{ ...entry, reviewedAt: READ_AT }] })).not.toContain(w.remove);
  });

  it('shows a damaged file, and one that cannot be read just now, beside the others', async () => {
    const message = 'This file could not be read just now. Try again.';
    const page = await drawn({
      entries: [entry],
      damaged: ['a'.repeat(16)],
      unreadable: [{ id: 'b'.repeat(16), message }],
    });
    expect(page).toContain(w.damaged('a'.repeat(16)));
    expect(page).toContain(w.setAside);
    expect(page).toContain(`${'b'.repeat(16)}: ${message}`);
    expect(page).toContain('dev-1');
  });
});
