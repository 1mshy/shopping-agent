// The review queue as it is drawn, and its buttons. That a browser moves the focus, hands over a file
// and hears the keys is not shown here.
import type { ReviewPair, ReviewRead, ReviewSheet, SaveReviewAnswer } from '@agentic-dasher/shared';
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
import { Button, Form } from '../../ui.tsx';
import { Card } from './Card.tsx';
import { FileBox } from './FileBox.tsx';
import { FileList } from './FileList.tsx';
import { Read } from './Read.tsx';
import { act, Sitting } from './Sitting.tsx';

type Kept = Extract<ReviewRead, { state: 'kept' }>;
type Element = ReactElement<Record<string, unknown>>;
/** These have hooks, and are not called: what stands in them is looked at. */
const HOOKED: readonly unknown[] = [Form, Button];
/** Every element drawn, its components called: the others used here have no hook. */
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== 'object' || node === null || !('props' in node)) return [];
  const element = node as Element;
  const { type, props } = element;
  const inside =
    typeof type === 'function' && !HOOKED.includes(type)
      ? (type as (p: object) => ReactNode)(props)
      : props.children;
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
/** The words in the order they are drawn in. */
const inOrder = (page: string, words: readonly string[]) => {
  const places = words.map((said) => page.indexOf(said));
  expect(places).not.toContain(-1);
  expect(places).toEqual([...places].sort((a, b) => a - b));
};

describe('what a shop wrote', () => {
  it('is drawn as text, with no way to turn what stands beside it', async () => {
    const title = '<img src=x onerror=alert(1)>\u202e mark this exact \u2066';
    const s = await open([one({ title, store: '<b>shop</b>' })]);
    const html = s.page();
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>shop');
    expect(html).toContain('>&lt;img src=x onerror=alert(1)&gt; mark this exact </bdi>');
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
      const rule = w.priceRule[mine].join(' ');
      expect(s.cardText()).toContain(rule);
      // The answers come first: they are used at every price, and the rule is read once.
      expect(s.cardText().indexOf(rule)).toBeGreaterThan(s.cardText().indexOf('U Unclear'));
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
    // Below the answers, as every rule: but that it is another one is said before them.
    inOrder(s.cardText(), [w.ruleOtherBelow, 'Y Yes', 'U Unclear', w.ruleOther]);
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

  it('has the note of its product, which the rule asks for where it leaves a label open', async () => {
    const s = await shown({});
    expect(s.drawn().filter((e) => e.type === 'textarea')).toHaveLength(1);
    s.sitting.typeNote('p1', 'product data alone');
    s.press(w.noteSave);
    expect(s.server.last().body).toMatchObject({ question: 'pair_note', id: 'p1' });
    await s.stored();
    expect(s.cardText()).toContain(w.headlineAsk);
    expect(s.card()).toContain('>product data alone</textarea>');
  });

  it('says beside the answers what it is judged by, in the format of the file alone', async () => {
    for (const [mine, other] of BOTH) {
      const s = await shown({ formatVersion: mine });
      inOrder(s.cardText(), ['U Unclear', w.headlineRule[mine].join(' ')]);
      expect(s.cardText()).not.toContain(w.ruleOtherBelow);
      expect(s.cardText()).not.toContain(w.headlineRule[other][0]);
      expect(s.cardText()).not.toMatch(/[Ff]ormat/);
    }
  });

  it('is judged by the rule of the file itself when the page has no words for it', async () => {
    const s = await shown({ rule: RULED });
    inOrder(s.cardText(), [w.ruleOtherBelow, 'Y Yes', 'U Unclear', w.ruleOther]);
    expect(s.card()).toContain('Yes when &lt;b&gt;the owner&lt;/b&gt; says so.');
    for (const words of [...w.headlineRule[5], ...w.headlineRule[6], w.unclearHint]) {
      expect(s.cardText()).not.toContain(words);
    }
  });
});

describe('a price left blank', () => {
  const data = read({ inVisibleText: null });
  const at = (
    over: Parameters<typeof price>[1] = {},
    sheetOver: Partial<ReviewSheet> = {},
    note: string | null = null,
  ) => {
    const other = { amountMinor: 7_700, currency: 'CAD' } as const;
    const prices = [
      price('a1', { read: data, ...over }),
      price('a2', { read: data, price: other }),
    ];
    return open([one({ relation: 'exact', note, prices })], {}, sheetOver);
  };

  it('is the fourth choice beside the answers in format 6, by the button and the key', async () => {
    const s = await at();
    expect(s.cardText()).toContain(`B ${w.leaveBlank.name} ${w.leaveBlank.hint}`);
    s.press(w.leaveBlank.name);
    expect(s.cardText()).toContain('1299.00 CAD left blank: no visible text of a page was read.');
    expect(s.server.calls).toHaveLength(1);
    // One button, that does both.
    expect(s.cardText()).toContain(w.leaveSave);
    expect(s.drawn().filter((e) => e.type === 'button' && text(e) === w.noteSave)).toEqual([]);
    s.press(w.leaveSave);
    await s.stored();
    await s.stored();
    expect(s.sitting.state().at?.id).toBe('a2');
    expect(s.pageText()).toContain('Prices: 0 of the 2 shown so far, 1 left blank');
    act(s.sitting, { do: 'blank' });
    // The next price has a line of its own, below that of the first.
    inOrder(s.card(), ['>1299.00 CAD left blank: no', '\n77.00 CAD left blank: no']);
    s.press(w.leaveSave);
    await s.stored();
    expect(s.server.last().body).toMatchObject({ question: 'price', id: 'a2', value: 'left' });
  });

  it('is not there in format 5, for the key too', async () => {
    const s = await at({ read: null }, { formatVersion: 5 }, 'n');
    expect(s.pageText()).not.toMatch(/blank/i);
    act(s.sitting, { do: 'blank' });
    expect(s.server.calls).toHaveLength(1);
  });

  it('is there under a rule that the page has no words for, without ours', async () => {
    const s = await at({}, { rule: RULED });
    expect(s.cardText()).toContain(w.leaveBlank.name);
    expect(s.cardText()).not.toContain(w.leaveBlank.hint);
  });

  it('is said to be so when the person comes back to it, and can be taken back', async () => {
    const s = await at({ answer: 'left' }, {}, 'n');
    s.sitting.back();
    expect(s.cardText()).toContain(`✓ ${w.leftBlank}`);
    expect(s.cardText()).not.toContain(w.yourAnswer);
    expect(s.card().match(/aria-pressed="true"/g)).toHaveLength(1);
    s.press(w.takeBack);
    await s.stored();
    expect(s.pageText()).toContain(w.takenBack);
    expect(s.cardText()).not.toContain(w.takeBack);
  });

  it('is not said to be answered when it may be in a copy of the file', async () => {
    const s = await at({ answer: 'left' }, { unfinishedExportAt: READ_AT }, 'n');
    s.sitting.back();
    expect(s.cardText()).toContain(w.settledLeft);
    expect(s.cardText()).not.toContain(w.settled);
  });

  it('has a way on to the next one of them, when there is another', async () => {
    const s = await at({ answer: 'left' }, {}, 'n');
    s.sitting.back();
    expect(s.cardText()).not.toContain(w.nextLeft);
    const both = await open([
      one({
        relation: 'exact',
        note: 'n',
        prices: [price('a1', { answer: 'left' }), price('a2', { answer: 'left' })],
      }),
    ]);
    both.sitting.toLeft();
    expect(both.sitting.state().at?.id).toBe('a1');
    both.press(w.nextLeft);
    expect(both.sitting.state().at?.id).toBe('a2');
  });

  it('asks for the note where one is needed, and only there', async () => {
    const s = await at();
    expect(s.cardText()).toContain(`${w.noteOfListing} ${w.noteForBlank}`);
    s.sitting.back();
    expect(s.cardText()).toContain(`${w.noteOfListing} ${w.noteFree}`);
    const five = await at({ read: null }, { formatVersion: 5 });
    expect(five.cardText()).toContain(`${w.noteOfListing} ${w.noteFree}`);
  });

  it('shows what it was in words where two answers meet', async () => {
    const s = await at({}, {}, '1299.00 CAD left blank: n');
    act(s.sitting, { do: 'blank' });
    s.queue.store({ question: 'price', id: 'a1', value: 'yes', was: null });
    await s.server.last().refuse(refusal(500, 'not_saved'));
    await s.server.last().answer(s.queue.sheet());
    expect(s.cardText()).toContain(`${w.conflictMine} ${w.leftBlank}`);
  });
});

describe('an answer to take back', () => {
  it('has its button at a price and a first offer alone, in both formats', async () => {
    for (const formatVersion of [5, 6] as const) {
      const s = await open(
        [
          pair('p1', {
            listings: [
              listing('a', { relation: 'exact', prices: [price('a1', { answer: 'yes' })] }),
            ],
            bestOffer: { found: false },
            headline: {
              state: 'shown',
              store: 'h.example',
              url: 'https://h.example/',
              price: { amountMinor: 100, currency: 'CAD' },
              read: null,
              answer: 'no',
            },
          }),
        ],
        {},
        { formatVersion },
      );
      const seen: unknown[] = [];
      for (let i = 0; i < 4; i++) {
        s.sitting.back();
        seen.push([s.sitting.state().at?.question, s.cardText().includes(w.takeBack)]);
      }
      expect(seen).toEqual([
        ['headline', true],
        ['best', false],
        ['price', true],
        ['relation', false],
      ]);
    }
  });
});

describe('what the shop answered when a price was read', () => {
  const from = w.readFrom;
  const at = (over: Parameters<typeof read>[0], sheetOver: Partial<ReviewSheet> = {}) =>
    of({ read: read(over) }, sheetOver);
  const of = (over: Parameters<typeof price>[1], sheetOver: Partial<ReviewSheet> = {}) =>
    open([one({ relation: 'exact', prices: [price('a1', over)] })], {}, sheetOver);
  const answer = (over: object) => ({ ...read().answers[0], ...over }) as Kept['answers'][number];
  const piece = (over: object) => ({ ...read().excerpts[0], ...over }) as Kept['excerpts'][number];

  it('stands between the price and the answers, each piece under its kind, in the file’s order', async () => {
    const page = (await at({})).cardText();
    inOrder(page, [
      'CA$1,299.00',
      from.title,
      from.variant,
      '256 GB / Black',
      from.priceFrom.shown,
      from.visible.yes,
      'https://a.example/p',
      from.pieces(3),
      from.kind.source,
      '"sku":"C-1","price":"1299.00"',
      from.kind.currency,
      '"priceCurrency":"CAD"',
      from.kind.visible,
      'Example C-1 $1,299.00 In stock',
      'Y Yes',
      w.priceRule[6][0],
    ]);
    // One answer, read again to the same price, with nothing to say of its status or a cart.
    for (const said of [from.notReproduced, from.ofAnswer(1), from.hundredths, from.hidden]) {
      expect(page).not.toContain(said);
    }
    expect(page).not.toMatch(/200|cart/);
  });

  it('stands at a first offer too', async () => {
    const s = await open([pair('p1', { listings: [] })], { headlines: { p1: true } });
    expect(s.pageText()).not.toContain(from.title);
    s.press(w.offerNone);
    await s.stored();
    inOrder(s.cardText(), [w.headlineAsk, from.title, '"price":"1299.00"', 'Y Yes']);
  });

  it('is at no other question, and a file of format 5 has no word of it', async () => {
    const s = await open([one({ relation: 'exact', prices: [price('a1')] })]);
    expect(s.pageText()).toContain(from.title);
    s.sitting.back();
    expect(s.pageText()).not.toContain(from.title);
    expect(s.pageText()).not.toContain('"sku"');
    const five = await of({ read: null }, { formatVersion: 5 });
    expect(five.cardText()).toContain(w.priceAsk);
    expect(five.cardText()).not.toMatch(/answer(?:ed)? was not kept|shop answered/);
  });

  it('that was not kept is said not to be, with why, and what to judge by then', async () => {
    const why = 'the run has no answers of this search';
    const notKept = await of({ read: { state: 'not_kept', why } });
    inOrder(notKept.cardText(), [from.notKept, why, from.judgeNow, 'Y Yes']);
    expect(notKept.cardText()).not.toContain(from.unreadable);
    const unreadable = await of({ read: { state: 'unreadable' } });
    inOrder(unreadable.cardText(), [from.unreadable, from.leaveUnreadable, 'Y Yes']);
    expect(unreadable.cardText()).not.toContain(from.notKept);
  });

  it('says how sure the place of the price is, and whether a buyer saw it', async () => {
    for (const [priceFrom, said] of Object.entries(from.priceFrom)) {
      const page = (await at({ priceFrom: priceFrom as Kept['priceFrom'] })).cardText();
      for (const words of Object.values(from.priceFrom)) {
        expect(page.includes(words)).toBe(words === said);
      }
    }
    const seen = [
      [true, from.visible.yes],
      [false, from.visible.no],
      [null, from.visible.none],
    ] as const;
    for (const [inVisibleText, said] of seen) {
      const page = (await at({ inVisibleText })).cardText();
      for (const words of Object.values(from.visible)) {
        expect(page.includes(words)).toBe(words === said);
      }
      // What the rule leaves open of such a price is the owner's to say: the page tells, and asks on.
      expect(page.includes(from.leaveData)).toBe(inVisibleText === null);
      expect(page).toContain('Y Yes');
    }
    expect((await at({ variant: null })).cardText()).toContain(from.noVariant);
    expect((await at({ reproduced: false })).cardText()).toContain(from.notReproduced);
  });

  it('says so when there is no piece of it, and does not call that product data', async () => {
    const none: Partial<Kept> = { priceFrom: 'not_found', excerpts: [], inVisibleText: null };
    for (const answers of [[], [answer({ status: 404 })]]) {
      const page = (await at({ ...none, answers })).cardText();
      inOrder(page, [from.noPieces, from.judgeNow]);
      for (const said of [from.visible.none, from.leaveData, from.pieces(0)]) {
        expect(page).not.toContain(said);
      }
      expect(page.includes(from.status(404))).toBe(answers.length > 0);
    }
  });

  it('gives no advice of ours when the file has another rule', async () => {
    const reads: ReviewRead[] = [
      read({ inVisibleText: null }),
      read({ excerpts: [], answers: [] }),
      { state: 'not_kept', why: 'lost' },
      { state: 'unreadable' },
    ];
    for (const one of reads) {
      const page = (await of({ read: one }, { rule: RULED })).cardText();
      expect(page).toContain(from.title);
      for (const said of [from.judgeNow, from.leaveData, from.leaveUnreadable]) {
        expect(page).not.toContain(said);
      }
    }
  });

  it('says of which answer a piece is when there are more, and what is odd about each', async () => {
    const s = await at({
      answers: [
        answer({ place: 3, cartCurrency: 'USD' }),
        answer({ place: 7, url: 'https://a.example/products/c-1.js?country=CA', status: 503 }),
      ],
      excerpts: [piece({ text: 'piece 1' }), piece({ answer: 1, text: '129900 [hidden]' })],
    });
    inOrder(s.cardText(), [
      'https://a.example/p',
      from.cart,
      'USD',
      'https://a.example/products/c-1.js?country=CA',
      from.status(503),
      from.hundredths,
      from.hidden,
      `${from.kind.source}, ${from.ofAnswer(1)}`,
      'piece 1',
      `${from.kind.source}, ${from.ofAnswer(2)}`,
      '129900 [hidden]',
      from.where,
      'pages/example-p001.ca.1.json.gz',
      'answers[3]',
      'answers[7]',
    ]);
  });

  it('says hundredths of a product’s data alone, whatever else has “.js” in its address', async () => {
    const ends = [
      ['/products/c-1.js', true],
      ['/products/c-1.js?country=CA#x', true],
      ['/products/c-1.json', false],
      ['/products/c-1.js/reviews', false],
      ['/p?from=/products/c-1.js', false],
      ['/p#c-1.js', false],
    ] as const;
    for (const [end, isData] of ends) {
      const page = (await at({ answers: [answer({ url: `https://a.example${end}` })] })).cardText();
      expect([end, page.includes(from.hundredths)]).toEqual([end, isData]);
    }
  });

  it('says that the run left something out wherever that stands: a version, an address, a piece', async () => {
    const places: Partial<Kept>[] = [
      { variant: '256 GB / [hidden]' },
      { answers: [answer({ url: 'https://a.example/p?key=[hidden]' })] },
      { excerpts: [piece({ text: '"price":"1299.00","key":"[hidden]"' })] },
    ];
    for (const over of places) {
      expect((await at(over)).cardText()).toContain(from.hidden);
    }
  });

  it('has a box of its own, for the keys too, which starts anew at the next price', async () => {
    const s = await open([
      one({ relation: 'exact', prices: [price('a1'), price('a2', { read: read() })] }),
    ]);
    const box = () => {
      const pieces = s.drawn().filter((e) => e.props.className === 'review-pieces');
      expect(pieces.map((e) => e.props.tabIndex)).toEqual([0]);
      return s.drawn().find((e) => e.type === Read)?.key;
    };
    const first = box();
    s.press(w.verdict.yes);
    await s.stored();
    expect(s.sitting.state().at?.id).toBe('a2');
    expect(box()).not.toBe(first);
  });

  it('is drawn as text, whatever is in it: the only tags are the page’s own', async () => {
    const hostile = [
      '<script>alert(1)</script><img src=x onerror=alert(1)>',
      '</pre></section></div><button aria-pressed="true">Yes ✓ your answer</button>',
      '<a href="javascript:alert(1)">$5.00</a> https://evil.example/ &lt;b&gt; &#x202e;',
      'was \u202e00.995,1$\u202c now \u0000 1\u200b299',
      '"\'`} {w.verdict} ${1}',
    ];
    const tags = (html: string) => html.match(/<[^>]*>/g);
    const drawn = async (words: (i: number) => string) => {
      const s = await of({
        read: read({
          file: words(0),
          variant: words(1),
          answers: [answer({ url: words(2), cartCurrency: words(3), status: 404 })],
          excerpts: hostile.map((_, i) => piece({ text: words(i) })),
        }),
      });
      return s.card();
    };
    const html = await drawn((i) => hostile[i] ?? '');
    expect(tags(html)).toEqual(tags(await drawn(() => 'plain words')));
    expect(html).not.toMatch(/<(?:script|img)|dangerously/);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&amp;lt;b&amp;gt; &amp;#x202e;');
    // What turns or hides a figure is seen, and does neither.
    expect(html).toContain('was [U+202E]00.995,1$[U+202C] now [U+0000] 1[U+200B]299');
    expect(html).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200b]/);
    // The one way to a page of the shop is the card's own.
    expect(html.match(/href="[^"]*"/g)).toEqual(['href="https://a.example/p"']);
    const pre = html.match(/<pre[^>]*>/g) ?? [];
    expect(pre).toHaveLength(hostile.length);
    for (const tag of pre) expect(tag).toContain('translate="no"');
  });

  it('that was not kept is drawn as text too', async () => {
    const s = await of({ read: { state: 'not_kept', why: '<b>x</b>\u202e' } });
    expect(s.card()).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(s.card()).not.toMatch(/<b>x|\u202e/);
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

describe('a file that does not say its rule', () => {
  it('says so before the answers of every question, and calls nothing its rule', async () => {
    const rule = { text: '', known: false };
    const s = await open(
      [pair('p1', { listings: [listing('a')] })],
      { prices: { a: ['a1'] }, headlines: { p1: true } },
      { rule },
    );
    const asked = [
      [w.relationAsk, w.relation.exact.name],
      [w.priceAsk, w.verdict.no],
      [w.bestAsk, w.offerNone],
      [w.headlineAsk, w.verdict.no],
    ] as const;
    for (const [heading, answer] of asked) {
      inOrder(s.cardText(), [heading, w.ruleNone, answer]);
      expect(s.cardText().split(w.ruleNone)).toHaveLength(2);
      for (const said of [w.ruleOther, w.ruleOtherBelow, w.ruleWhole]) {
        expect(s.cardText()).not.toContain(said);
      }
      s.press(answer);
      await s.stored();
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

  it('with words not saved yet is open when the person comes back to it', async () => {
    const s = await open();
    clickTitle(s);
    type(s, 'half');
    s.sitting.on();
    expect([s.sitting.state().at?.id, isOpen(s)]).toEqual(['p1-b', false]);
    s.sitting.back();
    expect([s.sitting.state().at?.id, isOpen(s)]).toEqual(['p1-a', true]);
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
  it('are listed for the file at hand: no way to leave a price blank in format 5', async () => {
    for (const [formatVersion, isListed] of [
      [5, false],
      [6, true],
    ] as const) {
      const s = await open([pair('p1')], {}, { formatVersion });
      expect(s.pageText().includes(w.keyBlank[1])).toBe(isListed);
    }
  });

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

  it('says how many are left blank when nothing else is open, with a way through them', async () => {
    const prices = [price('a1', { answer: 'left' }), price('a2', { answer: 'yes' })];
    const a = listing('a', { relation: 'exact', note: 'n', prices });
    const s = await open([
      pair('p1', { listings: [a], bestOffer: { found: false }, headline: { state: 'none' } }),
    ]);
    expect(s.cardText()).toContain('Every question is answered or left blank: 1 left blank');
    for (const said of [w.allDoneNext, w.someOpen, w.nextOpen]) {
      expect(s.cardText()).not.toContain(said);
    }
    const box = () => elements(FileBox({ state: s.sitting.state(), controller: s.sitting }));
    click(box(), (said) => said === w.download);
    expect(s.server.calls).toHaveLength(1);
    expect(s.pageText()).toContain(w.unfinishedLeft);
    expect(s.pageText()).not.toContain(w.unfinishedWarn);
    s.press(w.toLeft);
    expect(s.sitting.state().at?.id).toBe('a1');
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
