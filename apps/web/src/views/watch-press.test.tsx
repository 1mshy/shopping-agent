// The watch page while a person types and presses (P2-V1): what they typed is never lost to a page
// that is read again, "Check now" asks about this watch, and its notice goes when the page is new.
// And a listing's history as it is shown, with the room its chart leaves for the prices.
import type { WatchDetail, WatchListingView, WatchView } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../strings.ts';
import { HistoryPanel } from './History.tsx';
import { draw } from './hands.ts';
import PriceChart from './PriceChart.tsx';
import { Rules, WatchDetailView } from './WatchDetail.tsx';

vi.mock('react', async (original) => ({
  ...(await original<object>()),
  ...(await import('./hands.ts')).hooks,
}));
const plots = vi.hoisted(() => [] as { axes: { size?: unknown }[]; series: object[] }[]);
vi.mock('uplot', () => ({
  default: class {
    width = 600;
    constructor(options: (typeof plots)[number]) {
      plots.push(options);
    }
  },
}));

const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
const NEXT = '2026-11-20T09:30:00.000Z';
let watch: WatchView;
let listings: readonly WatchListingView[];
/** What `POST /refresh` answers for the watch. */
let state: unknown;
let asked: { method: string; path: string; body: unknown }[];
let answers: Record<string, unknown>;
/** The next answer to this method says what was so when it was asked for, and comes once let go. */
let slow: { readonly method: string; readonly over: Promise<void> } | null;
function slowly(method: string) {
  let letGo = () => {};
  const over = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  slow = { method, over };
  return letGo;
}

beforeEach(() => {
  vi.useFakeTimers();
  // Nothing has the focus here: where it goes is tested in buttons.test.tsx, which has a document.
  const body = {};
  vi.stubGlobal('document', { body, activeElement: body, addEventListener() {} });
  watch = {
    id: 7,
    kind: 'query',
    input: 'Widget',
    market: 'CA',
    currency: 'CAD',
    rules: { targetPrice: null, dropBasisPoints: 500, restock: false },
    targetCurrencyMismatch: false,
    cooldownSeconds: 43_200,
    status: 'active',
    alerts: { can: true },
    noShopReadable: false,
    createdAt: '2026-11-20T09:00:00.000Z',
    pausedAt: null,
    archivedAt: null,
    restockEnabledAt: null,
    reference: null,
    lookup: null,
    counts: { tracked: 1, candidate: 0, excluded: 0 },
    lastAlerts: { price_drop: null, restock: null },
  };
  listings = [];
  state = { state: 'not_due', nextCheckAt: NEXT };
  asked = [];
  answers = {};
  slow = null;
  /** The watch as the server gives it: a target in another currency than its own is flagged. */
  const served = (): WatchView => {
    const target = watch.rules.targetPrice;
    const targetCurrencyMismatch =
      target !== null && watch.currency !== null && target.currency !== watch.currency;
    return { ...watch, targetCurrencyMismatch };
  };
  const answer = (url: string, init: { method: string; body?: string }) => {
    const path = url.replace('/api', '');
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    asked.push({ method: init.method, path, body });
    if (init.method === 'PATCH') {
      const refuse = (code: string, message: string) =>
        Response.json({ error: { code, message } }, { status: 409 });
      if (watch.status === 'archived') return refuse('archived', 'an archived watch cannot change');
      const given = body.targetPrice?.currency;
      if (given !== undefined && watch.currency !== null && given !== watch.currency) {
        return refuse('currency_mismatch', `The server refused a target in ${given}.`);
      }
      const rules = { ...watch.rules, ...body };
      // As core watches/intake.ts: a watch with no rule left gets the default.
      const none = rules.dropBasisPoints === null && rules.targetPrice === null && !rules.restock;
      watch = { ...watch, rules: none ? { ...rules, dropBasisPoints: 500 } : rules };
      return Response.json({ watch: served() });
    }
    if (path === '/watches/7') {
      return Response.json({ watch: served(), listings } satisfies WatchDetail);
    }
    if (path === '/refresh') return Response.json({ runId: 1, joined: false, watch: state });
    return Response.json(answers[path] ?? { settings: [] });
  };
  vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
    const given = answer(url, init);
    if (slow?.method === init.method) {
      const { over } = slow;
      slow = null;
      await over;
    }
    return given;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  plots.length = 0;
});

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const open = () => draw(() => <WatchDetailView id={7} onBack={() => {}} />, pass);
const reads = () => asked.filter((a) => a.path === '/watches/7' && a.method === 'GET').length;
const IN_HAND = ['due', 'being_checked_or_soon'] as const;

describe('the head of the page', () => {
  it('says beside "active" that no shop can be read, where the server says so (P2-W5)', async () => {
    const WORDS = 'no shop can be read for a price at the moment';
    expect((await open()).text()).not.toContain(WORDS);
    watch = { ...watch, noShopReadable: true };
    expect((await open()).text()).toContain(`active${WORDS}`);
  });
});

describe('what is typed and not saved', () => {
  it.each([
    ['nothing is due', { state: 'not_due', nextCheckAt: NEXT }],
    ['the watch is paused', { state: 'paused' }],
    ['no country is set', { state: 'market_not_set' }],
    ['a check is under way', { state: 'due' }],
  ])('stays when "Check now" reads the page again: %s', async (_name, answer) => {
    state = answer;
    const page = await open();
    await page.type('target', '90');
    await page.type('drop', '12.5');
    await page.tick(true);
    const before = reads();
    await page.press('Check now');
    await page.after(3_000);
    await page.after(3_000);
    expect(reads()).toBe(before + 1);
    expect([page.field('target'), page.field('drop'), page.ticked()]).toEqual(['90', '12.5', true]);
  });

  it('stays while the other fields follow what is saved elsewhere', async () => {
    const page = await open();
    await page.type('target', '90');
    watch = { ...watch, rules: { targetPrice: cad(5_000), dropBasisPoints: 700, restock: true } };
    await page.press('Check now');
    expect([page.field('target'), page.field('drop'), page.ticked()]).toEqual(['90', '7', true]);
  });

  it('a field typed back to what is saved follows it again', async () => {
    const page = await open();
    await page.type('drop', '6');
    await page.type('drop', '5');
    await page.tick(true);
    await page.tick(false);
    watch = { ...watch, rules: { targetPrice: null, dropBasisPoints: 700, restock: true } };
    await page.press('Check now');
    expect([page.field('drop'), page.ticked()]).toEqual(['7', true]);
  });

  it('is what is saved, and then the saved value stands and follows later ones', async () => {
    const page = await open();
    await page.type('target', '90');
    await page.submit();
    expect(asked.find((a) => a.method === 'PATCH')?.body).toEqual({
      restock: false,
      dropBasisPoints: 500,
      targetPrice: cad(9_000),
    });
    expect(page.field('target')).toBe('90.00');
    expect(page.text()).toContain('Rules saved.');
    watch = { ...watch, rules: { ...watch.rules, targetPrice: cad(8_000) } };
    await page.press('Check now');
    expect(page.field('target')).toBe('80.00');
  });

  it('a drop emptied with no other rule on: what was stored instead, why, and what to do', async () => {
    const page = await open();
    await page.type('drop', '');
    await page.submit();
    const SAID =
      'Rules saved, with a drop of at least 5%: a watch always has a rule, and no other one is set here. To be rid of the drop, set a target price or tick “Alert when back in stock”, and empty the drop again. To get no alerts at all, pause the watch.';
    expect(page.text()).toContain(SAID);
    expect(page.field('drop')).toBe('5');
    // As it says: beside the restock alert the drop is off, and the notice of the Save before goes.
    await page.tick(true);
    await page.type('drop', '');
    await page.submit();
    expect(watch.rules).toEqual({ targetPrice: null, dropBasisPoints: null, restock: true });
    expect(page.text()).toContain('Rules saved.');
    expect(page.text()).not.toContain(SAID);
    expect(page.field('drop')).toBe('');
  });

  it('and that notice goes with the next Save, also one that saves nothing', async () => {
    const page = await open();
    await page.type('drop', '');
    await page.submit();
    await page.type('drop', '200');
    await page.submit();
    expect(page.text()).not.toContain('Rules saved');
    expect(page.text()).toContain(t.dropInvalid);
  });

  it('is not lost to a save under way when it was typed', async () => {
    const page = await open();
    await page.type('target', '90');
    const letGo = slowly('PATCH');
    await page.submit();
    await page.type('target', '95');
    letGo();
    await page.after(0);
    expect(asked.find((a) => a.method === 'PATCH')?.body).toMatchObject({
      targetPrice: cad(9_000),
    });
    expect(page.text()).toContain('Rules saved.');
    expect(page.field('target')).toBe('95');
  });

  it.each([
    ['', 'the target was none'],
    ['80.00', 'the target was CA$80'],
  ])('put back to "%s" during a save, is not lost to it: %s', async (old) => {
    const targetPrice = old === '' ? null : cad(8_000);
    watch = { ...watch, rules: { targetPrice, dropBasisPoints: 500, restock: false } };
    const page = await open();
    await page.type('target', '90');
    await page.type('drop', '6');
    await page.tick(true);
    const letGo = slowly('PATCH');
    await page.submit();
    await page.type('target', old);
    await page.type('drop', '5');
    await page.tick(false);
    letGo();
    await page.after(0);
    expect(page.text()).toContain('Rules saved.');
    expect([page.field('target'), page.field('drop'), page.ticked()]).toEqual([old, '5', false]);
    // And it is what the next save sends.
    await page.submit();
    expect(watch.rules).toEqual({ targetPrice, dropBasisPoints: 500, restock: false });
  });

  it('put back during a save that fails, follows what is saved again', async () => {
    const page = await open();
    await page.type('drop', '6');
    const letGo = slowly('PATCH');
    const answering = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init: { method: string }) => {
      const given = await answering(url, init);
      return init.method === 'PATCH' ? Response.json({}, { status: 503 }) : given;
    });
    await page.submit();
    await page.type('drop', '5');
    letGo();
    await page.after(0);
    expect(page.text()).toContain('HTTP 503');
    watch = { ...watch, rules: { ...watch.rules, dropBasisPoints: 700 } };
    await page.press('Check now');
    expect(page.field('drop')).toBe('7');
  });

  it('once saved is shown at once, before the page is read again', async () => {
    const page = await open();
    await page.type('target', '90');
    const letGo = slowly('GET');
    await page.submit();
    expect(page.field('target')).toBe('90.00');
    letGo();
    await page.after(0);
    expect(page.field('target')).toBe('90.00');
  });

  it('what was saved is not taken back by an older read of the page that comes late', async () => {
    const page = await open();
    await page.type('target', '90');
    const letGo = slowly('GET');
    await page.press('Check now');
    await page.submit();
    expect(page.field('target')).toBe('90.00');
    letGo();
    await page.after(0);
    expect(page.field('target')).toBe('90.00');
  });
});

describe('the rules form', () => {
  it('sends a cleared target as cleared, and a changed restock tick', async () => {
    watch = { ...watch, rules: { ...watch.rules, targetPrice: cad(9_000) } };
    const page = await open();
    await page.type('target', '');
    await page.tick(true);
    await page.submit();
    expect(asked.find((a) => a.method === 'PATCH')?.body).toEqual({
      restock: true,
      dropBasisPoints: 500,
      targetPrice: null,
    });
  });

  it('keeps what was typed when the save fails', async () => {
    const page = await open();
    await page.type('target', '90');
    vi.stubGlobal('fetch', async () => Response.json({}, { status: 503 }));
    await page.submit();
    expect(page.text()).toContain('HTTP 503');
    expect(page.text()).not.toContain('Rules saved.');
    expect(page.field('target')).toBe('90');
  });

  it('says of a target in another currency that it is never compared, not that it is met', async () => {
    // CA$60 was saved before the first read, which then was US$50.
    watch = {
      ...watch,
      currency: 'USD',
      rules: { ...watch.rules, targetPrice: cad(6_000) },
      targetCurrencyMismatch: true,
    };
    const read = {
      role: 'tracked',
      storeHost: 'us.example.com',
      trustTier: 'known',
      price: {
        effective: { amountMinor: 5_000, currency: 'USD' },
        sticker: null,
        observedAt: NEXT,
      },
      availability: 'in',
      otherCurrencyRead: null,
      gone: null,
    } as unknown as WatchListingView;
    const page = await draw(
      () => (
        <Rules
          watch={watch}
          listings={[read]}
          marketCurrency="CAD"
          onSave={() => {}}
          onSaved={() => {}}
          onStale={async () => {}}
        />
      ),
      pass,
    );
    expect(page.text()).toContain('it is never compared.');
    await page.type('drop', '7');
    expect(page.text()).toContain('it is never compared.');
    expect(page.text()).not.toContain('already at or under this target');
    // A new amount is one of US dollars, and is compared once it is saved.
    await page.type('target', '55');
    expect(page.text()).toContain(
      'The last price read at us.example.com, US$50.00, is already at or under this target.',
    );
    expect(page.text()).not.toContain('it is never compared.');
    // No price is at or under this one.
    await page.type('target', '40');
    expect(page.text()).not.toContain('already at or under this target');
    expect(page.text()).not.toContain('it is never compared.');
  });

  describe('of a target saved in CA$ before the first read, which then was in US$', () => {
    const NEVER = 'it is never compared.';
    const label = (page: Awaited<ReturnType<typeof open>>) =>
      page.all('label').find((e) => e.props.htmlFor === 'target')?.text;
    async function readInUsd() {
      watch = { ...watch, currency: null };
      answers['/settings'] = { settings: [{ key: 'market.currency', value: 'CAD' }] };
      const page = await open();
      expect(label(page)).toBe('Target price (CAD)');
      await page.type('target', '60');
      await page.submit();
      expect(watch.rules.targetPrice).toEqual(cad(6_000));
      watch = { ...watch, currency: 'USD' };
      await page.press('Check now');
      asked = [];
      return page;
    }
    const sent = () => asked.filter((a) => a.method === 'PATCH').map((a) => a.body);

    it('names the currency of what stands in the field', async () => {
      const page = await readInUsd();
      expect([label(page), page.field('target')]).toEqual(['Target price (CAD)', '60.00']);
      expect(page.text()).toContain(NEVER);
      // A new amount is one of the watch's currency, and so is an empty field's next one.
      for (const typed of ['55', '60', '']) {
        await page.type('target', typed);
        expect(label(page)).toBe('Target price (USD)');
        expect(page.text()).not.toContain(NEVER);
      }
    });

    it('edited in part keeps its currency, and edited back is the saved target again', async () => {
      const page = await readInUsd();
      for (const part of ['60.0', '65.0']) {
        await page.edit('target', part);
        expect([label(page), page.field('target')]).toEqual(['Target price (CAD)', part]);
        expect(page.text()).toContain(
          'This amount is in CAD, but this watch compares only prices in USD.',
        );
      }
      await page.submit();
      expect(page.text()).toContain('Nothing was saved');
      await page.edit('target', '60.00');
      expect(page.text()).toContain(NEVER);
      await page.type('drop', '7');
      await page.submit();
      expect(sent()).toEqual([{ dropBasisPoints: 700, restock: false }]);
      expect(watch.rules.targetPrice).toEqual(cad(6_000));
    });

    it.each([
      ['the drop', { dropBasisPoints: 700, restock: false }],
      ['the restock tick', { dropBasisPoints: 500, restock: true }],
    ])('keeps it when only %s is changed and saved', async (_name, rules) => {
      const page = await readInUsd();
      if (rules.restock) await page.tick(true);
      else await page.type('drop', '7');
      await page.submit();
      expect(watch.rules).toEqual({ ...rules, targetPrice: cad(6_000) });
      expect(sent()).toEqual([rules]);
      expect(page.text()).toContain('Rules saved.');
      expect(page.text()).toContain(NEVER);
      expect([label(page), page.field('target')]).toEqual(['Target price (CAD)', '60.00']);
    });

    it('sends a new amount in the currency the label names, and clears it when emptied', async () => {
      const page = await readInUsd();
      await page.type('target', '55');
      await page.submit();
      expect(watch.rules.targetPrice).toEqual({ amountMinor: 5_500, currency: 'USD' });
      expect([label(page), page.field('target')]).toEqual(['Target price (USD)', '55.00']);
      expect(page.text()).not.toContain(NEVER);
      await page.type('target', '');
      await page.submit();
      expect(watch.rules.targetPrice).toBeNull();
    });
  });

  describe('of an amount typed before the watch took its currency (P2-V1-f2)', () => {
    type Page = Awaited<ReturnType<typeof open>>;
    const TYPED = 'This amount is in CAD, but this watch compares only prices in USD.';
    const NOTHING = 'Nothing was saved: the target in the field is in CAD';
    const IN_USD = 'This watch compares only prices in USD, so a target typed here is in USD.';
    const NEVER = 'it is never compared.';
    const label = (page: Page) => page.all('label').find((e) => e.props.htmlFor === 'target')?.text;
    /** What stands in the live region the field is described by. */
    const note = (page: Page) => {
      const by = page.all('input').find((e) => e.props.id === 'target')?.props['aria-describedby'];
      return page.all('div').find((e) => by !== undefined && e.props.id === by)?.text;
    };
    const stands = (page: Page) => [label(page), page.field('target')];
    const sent = () => asked.filter((a) => a.method === 'PATCH').map((a) => a.body);
    const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' as const });

    /** A watch no price was read for, its target saved in CA$ or none, and a market of CA$. */
    async function unread(targetPrice: WatchView['rules']['targetPrice'] = cad(6_000)) {
      watch = { ...watch, currency: null, rules: { ...watch.rules, targetPrice } };
      answers['/settings'] = { settings: [{ key: 'market.currency', value: 'CAD' }] };
      state = { state: 'due' };
      const page = await open();
      expect(label(page)).toBe('Target price (CAD)');
      return page;
    }
    /** "Check now", and what is typed before the page has read itself again, in US$ by then. */
    async function readInUsdWhile(page: Page, act: () => Promise<unknown>) {
      await page.press('Check now');
      await act();
      watch = { ...watch, currency: 'USD' };
      await page.after(4_000);
    }

    it.each([
      ['the saved target’s', cad(6_000)],
      ['the market’s', null],
    ])('keeps it in %s currency, says so, and is not saved', async (_name, targetPrice) => {
      const page = await unread(targetPrice);
      await readInUsdWhile(page, () => page.type('target', '45'));
      expect(stands(page)).toEqual(['Target price (CAD)', '45']);
      expect(note(page)).toContain(TYPED);
      expect(page.text()).not.toContain(NOTHING);
      await page.submit();
      expect(page.text()).toContain(NOTHING);
      expect(page.text()).not.toContain('Rules saved.');
      expect(sent()).toEqual([]);
      expect(watch.rules.targetPrice).toEqual(targetPrice);
      // The way out it names: an empty field's next amount is one of the watch's currency.
      await page.type('target', '');
      expect(label(page)).toBe('Target price (USD)');
      expect(note(page)).toBe(IN_USD);
      expect(page.text()).not.toContain(NOTHING);
      await page.type('target', '45');
      expect(stands(page)).toEqual(['Target price (USD)', '45']);
      await page.submit();
      expect(sent()).toEqual([{ restock: false, dropBasisPoints: 500, targetPrice: usd(4_500) }]);
    });

    it('keeps it when the page is read again in the middle of typing', async () => {
      const page = await unread();
      await readInUsdWhile(page, () => page.type('target', '4'));
      // The browser's word on that second digit: "5" was put in, and "45" stands there.
      await page.edit('target', '45', '5');
      expect(stands(page)).toEqual(['Target price (CAD)', '45']);
      expect(note(page)).toContain(TYPED);
      await page.submit();
      expect(sent()).toEqual([]);
      // Nor does a keyboard that composes, and so gives the whole word at each key, begin another.
      await page.type('target', '456', 'insertCompositionText');
      expect(stands(page)).toEqual(['Target price (CAD)', '456']);
    });

    it.each([
      ['typed', 'insertText'],
      ['pasted', 'insertFromPaste'],
    ])('%s over, all of it, is a new amount in the watch’s currency', async (_name, how) => {
      const page = await unread();
      await readInUsdWhile(page, () => page.type('target', '45'));
      await page.submit();
      expect(page.text()).toContain(NOTHING);
      // The same digits too: a browser tells of that edit though the text stays as it was.
      await page.type('target', '45', how);
      expect(stands(page)).toEqual(['Target price (USD)', '45']);
      expect(note(page)).toBe(IN_USD);
      expect(page.text()).not.toContain(NOTHING);
      await page.edit('target', '455');
      await page.submit();
      expect(sent()).toEqual([{ restock: false, dropBasisPoints: 500, targetPrice: usd(45_500) }]);
    });

    it.each([
      ['emptied', 'CAD', 'USD', '60.00', 6_000],
      ['emptied', 'JPY', 'KRW', '9000', 9_000],
      ['left with spaces', 'CAD', 'USD', '60.00', 6_000],
      ['typed over', 'CAD', 'USD', '60.00', 6_000],
    ] as const)(
      '%s, takes the digits saved in %s as %s',
      async (how, was, is, digits, amountMinor) => {
        watch = {
          ...watch,
          rules: { ...watch.rules, targetPrice: { amountMinor, currency: was } },
        };
        watch = { ...watch, currency: null };
        const page = await open();
        state = { state: 'due' };
        watch = { ...watch, currency: is };
        await page.press('Check now');
        await page.after(4_000);
        expect(stands(page)).toEqual([`Target price (${was})`, digits]);
        const inIts = `This watch compares only prices in ${is}, so a target typed here is in ${is}.`;
        if (how !== 'typed over') {
          await page.edit('target', how === 'emptied' ? '' : '  ');
          expect([label(page), note(page)]).toEqual([`Target price (${is})`, inIts]);
        }
        await page.type('target', digits);
        expect([...stands(page), note(page)]).toEqual([`Target price (${is})`, digits, inIts]);
        await page.submit();
        expect(watch.rules.targetPrice).toEqual({ amountMinor, currency: is });
      },
    );

    describe('brought back by an undo', () => {
      const SAVED = ['Target price (CAD)', '60.00'];
      const undo = (page: Page, value: string) => page.turn('target', value, 'historyUndo');
      const redo = (page: Page, value: string) => page.turn('target', value, 'historyRedo');
      async function readInUsd() {
        const page = await unread();
        await readInUsdWhile(page, async () => {});
        return page;
      }

      it.each<[string, (page: Page) => Promise<unknown>]>([
        ['select all and Backspace', (page) => page.edit('target', '')],
        ['Tab and a stray key', (page) => page.type('target', '4')],
        [
          'five Backspaces',
          async (page) => {
            for (const left of ['60.0', '60.', '60', '6', '']) await page.edit('target', left);
          },
        ],
        ['a cut', (page) => page.turn('target', '', 'deleteByCut')],
        ['a paste over it', (page) => page.type('target', '45', 'insertFromPaste')],
      ])('after %s, the saved target is kept as saved', async (_name, lose) => {
        const page = await readInUsd();
        await lose(page);
        expect(stands(page)).not.toEqual(SAVED);
        await undo(page, '60.00');
        expect(stands(page)).toEqual(SAVED);
        expect(note(page)).toContain(NEVER);
        await page.type('drop', '7');
        await page.submit();
        expect(sent()).toEqual([{ restock: false, dropBasisPoints: 700 }]);
        expect(watch.rules.targetPrice).toEqual(cad(6_000));
        expect(stands(page)).toEqual(SAVED);
        expect(note(page)).toContain(NEVER);
      });

      it('another amount keeps the currency that stood there before the undo', async () => {
        const page = await readInUsd();
        await page.type('target', '5');
        await page.edit('target', '50', '0');
        await undo(page, '5');
        expect(stands(page)).toEqual(['Target price (USD)', '5']);
        await page.submit();
        expect(watch.rules.targetPrice).toEqual(usd(500));
      });

      it('and a US$ amount by the redo after it, is one of CA$ and is refused', async () => {
        const page = await readInUsd();
        await page.type('target', '4');
        await undo(page, '60.00');
        await redo(page, '4');
        expect(stands(page)).toEqual(['Target price (CAD)', '4']);
        expect(note(page)).toContain(TYPED);
        await page.submit();
        expect(page.text()).toContain(NOTHING);
        expect(sent()).toEqual([]);
      });

      it('or by a redo, the saved digits are the saved target', async () => {
        const page = await readInUsd();
        await page.edit('target', '');
        await page.type('target', '60.00', 'insertFromPaste');
        await undo(page, '');
        expect(label(page)).toBe('Target price (USD)');
        await redo(page, '60.00');
        expect(stands(page)).toEqual(SAVED);
        expect(note(page)).toContain(NEVER);
      });
    });

    it('emptied and typed again in its own currency, is the saved target', async () => {
      const page = await unread();
      watch = { ...watch, currency: 'CAD' };
      await page.press('Check now');
      await page.after(4_000);
      await page.type('target', '');
      await page.type('target', '60.00');
      await page.submit();
      expect(sent()).toEqual([{ restock: false, dropBasisPoints: 500 }]);
    });

    it('sends it when the watch took that very currency, or none yet', async () => {
      const page = await unread();
      await page.type('target', '45');
      await page.submit();
      expect(watch.rules.targetPrice).toEqual(cad(4_500));
      await page.type('target', '40');
      watch = { ...watch, currency: 'CAD' };
      await page.press('Check now');
      await page.after(4_000);
      expect(stands(page)).toEqual(['Target price (CAD)', '40']);
      expect(note(page)).toBe('');
      await page.submit();
      expect(watch.rules.targetPrice).toEqual(cad(4_000));
    });

    it('put back to the saved target, leaves the other rules to be saved', async () => {
      const page = await unread();
      await readInUsdWhile(page, async () => {
        await page.type('target', '45');
        await page.type('drop', '7');
      });
      await page.submit();
      expect(sent()).toEqual([]);
      await page.edit('target', '60.00');
      expect(label(page)).toBe('Target price (CAD)');
      expect(note(page)).toContain(NEVER);
      await page.submit();
      expect(sent()).toEqual([{ restock: false, dropBasisPoints: 700 }]);
      expect(watch.rules.targetPrice).toEqual(cad(6_000));
    });

    it('the CA$ digits typed while US$55 is saved are US$ from the first to the Save', async () => {
      const page = await unread();
      await readInUsdWhile(page, async () => {});
      await page.type('target', '55');
      const letGo = slowly('PATCH');
      await page.submit();
      await page.type('target', '60.00');
      expect([...stands(page), note(page)]).toEqual(['Target price (USD)', '60.00', IN_USD]);
      letGo();
      await page.after(0);
      expect(watch.rules.targetPrice).toEqual(usd(5_500));
      expect(stands(page)).toEqual(['Target price (USD)', '60.00']);
      await page.submit();
      expect(watch.rules.targetPrice).toEqual(usd(6_000));
    });

    it('before the first read is one of the saved target’s currency, not the market’s', async () => {
      watch = { ...watch, currency: null, rules: { ...watch.rules, targetPrice: cad(6_000) } };
      answers['/settings'] = { settings: [{ key: 'market.currency', value: 'USD' }] };
      const page = await open();
      await page.type('target', '55');
      expect(label(page)).toBe('Target price (CAD)');
      await page.submit();
      expect(watch.rules.targetPrice).toEqual(cad(5_500));
    });

    it('cannot be typed while no currency is known', async () => {
      watch = { ...watch, currency: null };
      const page = await open();
      const field = () => page.all('input').find((e) => e.props.id === 'target')?.props;
      expect(label(page)).toBe('Target price (set your market first)');
      expect(field()?.disabled).toBe(true);
      watch = { ...watch, currency: 'USD' };
      await page.press('Check now');
      expect(field()?.disabled).toBe(false);
    });

    it('is not said to be met by a price in the currency it was typed in', async () => {
      const read = {
        ...{ role: 'tracked', storeHost: 'shop.example.ca', trustTier: 'known', gone: null },
        price: { effective: cad(4_000), sticker: null, observedAt: NEXT },
        ...{ availability: 'in', otherCurrencyRead: null },
      } as unknown as WatchListingView;
      watch = { ...watch, currency: null };
      const page = await draw(
        () => (
          <Rules
            watch={watch}
            listings={[read]}
            marketCurrency="CAD"
            onSave={() => {}}
            onSaved={() => {}}
            onStale={async () => {}}
          />
        ),
        pass,
      );
      await page.type('target', '45');
      expect(page.text()).toContain('is already at or under this target');
      watch = { ...watch, currency: 'USD' };
      await page.type('drop', '6');
      expect(note(page)).toContain(TYPED);
      expect(page.text()).not.toContain('is already at or under this target');
    });

    it('tells a change of the label’s currency in a live region that is always there', async () => {
      const page = await unread();
      const region = () => {
        const all = page.all('div');
        const at = all.findIndex((e) => e.props.id === 'target-note');
        return all[at + 1]?.props;
      };
      expect(note(page)).toBe('');
      expect(region()).toMatchObject({ role: 'status', 'aria-live': 'polite' });
      await readInUsdWhile(page, async () => {});
      expect(note(page)).toContain('The saved target is in CAD');
      expect(note(page)).toContain('compares only prices in USD');
      await page.type('target', '5');
      expect(note(page)).toBe(IN_USD);
      expect(region()).toMatchObject({ role: 'status', 'aria-live': 'polite' });
    });

    it('tells what is no problem in the muted style, and what is one as a warning', async () => {
      const page = await unread();
      const styled = () => {
        const all = page.all('p');
        return all.find((e) => e.text !== '' && e.text === note(page))?.props.className;
      };
      await readInUsdWhile(page, async () => {});
      expect(styled()).toBe('msg warn');
      await page.type('target', '');
      expect(note(page)).toBe(IN_USD);
      expect(styled()).toBe('muted');
    });

    it('does not say "Rules saved." of a Save that saved nothing, nor of one under way', async () => {
      const page = await unread();
      await page.type('target', '50');
      await page.submit();
      expect(page.text()).toContain('Rules saved.');
      watch = { ...watch, currency: 'USD' };
      await page.type('target', '45');
      const letGo = slowly('PATCH');
      await page.submit();
      expect(page.text()).not.toContain('Rules saved.');
      letGo();
      await page.after(0);
      expect(page.text()).toContain(NOTHING);
      expect(page.text()).not.toContain('Rules saved.');
    });

    it('leaves another notice of the page when a Save begins', async () => {
      const page = await unread();
      await page.press('Check now');
      await page.type('drop', '0');
      await page.submit();
      expect(page.text()).toContain('The page refreshes in a moment.');
    });

    it('puts its refusal in again at each Save, so that it is announced again', async () => {
      const page = await unread();
      await readInUsdWhile(page, () => page.type('target', '45'));
      const said = () => page.all('p').find((e) => e.text.includes(NOTHING))?.key;
      await page.submit();
      const first = said();
      expect(first).toBeDefined();
      await page.type('drop', '7');
      expect(said()).toBe(first);
      await page.submit();
      expect(said()).toBeDefined();
      expect(said()).not.toBe(first);
    });

    it('tells it of an empty field too, and nothing where the currency is the expected one', async () => {
      const page = await unread(null);
      expect(note(page)).toBe('');
      await readInUsdWhile(page, async () => {});
      expect(label(page)).toBe('Target price (USD)');
      expect(note(page)).toBe(IN_USD);
      await page.type('target', '45');
      await page.submit();
      expect(stands(page)).toEqual(['Target price (USD)', '45.00']);
      expect(note(page)).toBe('');
    });

    describe('when the server refuses it because the page is behind', () => {
      it('shows the watch as it now is, and does not send it again', async () => {
        const page = await unread();
        await page.type('target', '55');
        watch = { ...watch, currency: 'USD' };
        const before = reads();
        await page.submit();
        expect(sent()).toHaveLength(1);
        expect(reads()).toBe(before + 1);
        expect(stands(page)).toEqual(['Target price (CAD)', '55']);
        expect(note(page)).toContain(TYPED);
        expect(page.text()).toContain(NOTHING);
        expect(page.text()).not.toContain('The server refused');
        await page.submit();
        expect(sent()).toHaveLength(1);
        await page.type('target', '');
        expect(page.text()).not.toContain(NOTHING);
        await page.type('target', '55');
        await page.submit();
        expect(watch.rules.targetPrice).toEqual(usd(5_500));
        expect(page.text()).toContain('Rules saved.');
      });

      it.each([
        ['emptied', '', null],
        ['put back', '60.00', cad(6_000)],
      ])('says so of every rule when the field was %s meanwhile', async (_n, typed, by) => {
        const page = await unread();
        await page.type('target', '55');
        await page.type('drop', '9');
        watch = { ...watch, currency: 'USD' };
        const letGo = slowly('PATCH');
        await page.submit();
        await page.type('target', typed);
        letGo();
        await page.after(0);
        expect(watch.rules).toMatchObject({ dropBasisPoints: 500, targetPrice: cad(6_000) });
        expect(page.all('p').find((e) => e.props.className === 'msg error')?.text).toBe(
          'Nothing was saved. The server refused a target in CAD.',
        );
        expect(page.field('drop')).toBe('9');
        await page.submit();
        expect(watch.rules).toMatchObject({ dropBasisPoints: 900, targetPrice: by });
        expect(page.text()).not.toContain('The server refused');
      });

      it('says so when another tab saved the very same target', async () => {
        const page = await unread();
        await page.type('target', '45.00');
        await page.type('drop', '9');
        watch = { ...watch, currency: 'USD', rules: { ...watch.rules, targetPrice: cad(4_500) } };
        await page.submit();
        expect(watch.rules.dropBasisPoints).toBe(500);
        expect(page.text()).toContain('The server refused a target in CAD.');
      });

      it('says so when what stands in the field by then is no amount', async () => {
        const page = await unread();
        await page.type('target', '55');
        watch = { ...watch, currency: 'USD' };
        const letGo = slowly('PATCH');
        await page.submit();
        await page.type('target', '');
        const reading = slowly('GET');
        letGo();
        await page.after(0);
        reading();
        await page.after(0);
        await page.type('target', '1.999');
        expect(page.text()).toContain('The server refused a target in CAD.');
      });

      it('says it once: its own words take the place of the server’s for good', async () => {
        const page = await unread();
        await page.type('target', '55');
        watch = { ...watch, currency: 'USD' };
        const answering = globalThis.fetch;
        vi.stubGlobal('fetch', async (url: string, init: { method: string }) =>
          init.method === 'GET' ? Response.json({}, { status: 503 }) : answering(url, init),
        );
        await page.submit();
        expect(page.text()).toContain('The server refused a target in CAD.');
        vi.stubGlobal('fetch', answering);
        await page.press('Check now');
        await page.after(4_000);
        expect(page.text()).toContain(NOTHING);
        expect(page.text()).not.toContain('The server refused');
        await page.type('target', '');
        expect(page.text()).not.toContain(NOTHING);
        expect(page.text()).not.toContain('The server refused');
      });

      it('takes no other Save until the watch is read again', async () => {
        const page = await unread();
        await page.type('target', '55');
        watch = { ...watch, currency: 'USD' };
        const letGo = slowly('GET');
        const save = () => page.all('button').find((b) => b.props.type === 'submit')?.props;
        await page.submit();
        expect(sent()).toHaveLength(1);
        expect(save()?.['aria-disabled']).toBe(true);
        await page.submit();
        expect(sent()).toHaveLength(1);
        letGo();
        await page.after(0);
        expect(save()?.['aria-disabled']).toBeUndefined();
      });

      it('says what the server said when the page cannot be read', async () => {
        const page = await unread();
        await page.type('target', '55');
        watch = { ...watch, currency: 'USD' };
        const answering = globalThis.fetch;
        vi.stubGlobal('fetch', async (url: string, init: { method: string }) =>
          init.method === 'GET' ? Response.json({}, { status: 503 }) : answering(url, init),
        );
        await page.submit();
        expect(page.text()).toContain('The server refused a target in CAD.');
        expect(page.field('target')).toBe('55');
      });

      it('says what the server said while a later read of the page is still to come', async () => {
        const page = await unread();
        await page.type('target', '55');
        watch = { ...watch, currency: 'USD' };
        state = { state: 'not_due', nextCheckAt: NEXT };
        const first = slowly('GET');
        await page.submit();
        const later = slowly('GET');
        await page.press('Check now');
        first();
        await page.after(0);
        expect(page.text()).toContain('The server refused a target in CAD.');
        later();
        await page.after(0);
        expect(stands(page)).toEqual(['Target price (CAD)', '55']);
        expect(note(page)).toContain(TYPED);
      });

      it('shows a watch archived meanwhile as archived, with what the server said', async () => {
        const page = await unread();
        await page.type('drop', '7');
        watch = { ...watch, status: 'archived' };
        await page.submit();
        expect(page.text()).toContain('an archived watch cannot change');
        const save = page.all('button').find((b) => b.text === 'Save');
        expect(save?.props.disabled).toBe(true);
      });

      it('reads nothing again after another failure', async () => {
        const page = await unread();
        await page.type('target', '55');
        const before = reads();
        const answering = globalThis.fetch;
        vi.stubGlobal('fetch', async (url: string, init: { method: string }) =>
          init.method === 'PATCH' ? Response.json({}, { status: 503 }) : answering(url, init),
        );
        await page.submit();
        // Nor does it say that nothing was saved, which it cannot know then.
        expect(page.text()).toContain('HTTP 503');
        expect(page.text()).not.toContain('Nothing was saved');
        expect(reads()).toBe(before);
      });
    });
  });

  it('leaves out a target nobody touched, so one saved elsewhere stands', async () => {
    watch = { ...watch, rules: { ...watch.rules, targetPrice: cad(9_000) } };
    const page = await open();
    watch = { ...watch, rules: { ...watch.rules, targetPrice: cad(8_000) } };
    await page.type('drop', '7');
    await page.submit();
    expect(watch.rules).toEqual({
      targetPrice: cad(8_000),
      dropBasisPoints: 700,
      restock: false,
    });
  });

  it('an error about a field goes when that field is put right, and not before', async () => {
    const DROP = 'The drop is a percent above 0';
    const TARGET = 'The target is an amount of CAD';
    const page = await open();
    await page.type('drop', '0');
    await page.type('target', '1.999');
    await page.submit();
    expect(page.text()).toContain(DROP);
    await page.type('target', '2');
    expect(page.text()).toContain(DROP);
    await page.type('drop', '6');
    expect(page.text()).not.toContain(DROP);
    await page.type('target', '1.999');
    expect(page.text()).not.toContain(TARGET);
    await page.submit();
    expect(page.text()).toContain(TARGET);
    await page.type('drop', '7');
    expect(page.text()).toContain(TARGET);
    await page.type('target', '1.99');
    expect(page.text()).not.toContain(TARGET);
    expect(asked.some((a) => a.method === 'PATCH')).toBe(false);
  });
});

describe('what the page says of a watch no alert can come from (P2-V1-f4)', () => {
  const NONE = /no alert can come from this watch/i;
  /** The live region that says it: always on the page, so that a change is announced. */
  const region = (page: Awaited<ReturnType<typeof open>>) => {
    const before = page.all('div').findIndex((e) => e.props.className === 'chips');
    return page.all('div')[before + 1];
  };
  it('says it, and no longer once a price is read in the watch’s currency', async () => {
    watch = {
      ...watch,
      currency: 'USD',
      alerts: { can: false, reason: 'other_currency', watch: 'USD', read: 'CAD' },
    };
    const page = await open();
    expect(region(page)?.text).toMatch(NONE);
    expect(region(page)?.props).toMatchObject({ role: 'status', 'aria-live': 'polite' });
    watch = { ...watch, alerts: { can: true } };
    await page.press('Check now');
    expect(page.text()).not.toMatch(NONE);
    expect(region(page)?.text).toBe('');
    expect(region(page)?.props).toMatchObject({ role: 'status', 'aria-live': 'polite' });
  });
  it('says it as soon as a Save leaves no rule that can alert, and not after the next', async () => {
    const page = await open();
    expect(page.text()).not.toMatch(NONE);
    watch = {
      ...watch,
      alerts: { can: false, reason: 'target_currency', target: 'CAD', watch: 'USD' },
    };
    const letGo = slowly('GET');
    await page.type('drop', '');
    await page.submit();
    expect(region(page)?.text).toMatch(NONE);
    letGo();
    await page.after(0);
    watch = { ...watch, alerts: { can: true } };
    await page.type('drop', '5');
    await page.submit();
    expect(page.text()).not.toMatch(NONE);
  });
  it('says nothing of a watch that can', async () => {
    const page = await open();
    expect(region(page)?.text).toBe('');
    expect(page.text()).not.toMatch(/no alert/i);
  });
});

describe('"Check now"', () => {
  it('asks about this watch, by its id', async () => {
    const page = await open();
    await page.press('Check now');
    expect(asked.find((a) => a.path === '/refresh')).toEqual({
      method: 'POST',
      path: '/refresh',
      body: { watchId: 7 },
    });
  });

  it('reads the page again at once when nothing is under way, and its sentence stays', async () => {
    const page = await open();
    const before = reads();
    await page.press('Check now');
    expect(reads()).toBe(before + 1);
    await page.after(10_000);
    expect(reads()).toBe(before + 1);
    expect(page.text()).toContain('Nothing is due yet: the next check is at');
  });

  it.each(IN_HAND)('%s: says that the page refreshes until it has', async (given) => {
    state = { state: given };
    const page = await open();
    const before = reads();
    await page.press('Check now');
    expect(page.text()).toContain('The page refreshes in a moment.');
    expect(reads()).toBe(before);
    await page.after(4_000);
    expect(reads()).toBe(before + 1);
    expect(page.text()).not.toContain('The page refreshes in a moment.');
  });

  it.each([
    ['nothing is due', { state: 'not_due', nextCheckAt: NEXT }],
    ['a listing is due', { state: 'due' }],
  ])('can be pressed again once the page is read: %s', async (_name, answer) => {
    state = answer;
    const page = await open();
    await page.press('Check now');
    await page.after(4_000);
    await page.press('Check now');
    expect(asked.filter((a) => a.path === '/refresh')).toHaveLength(2);
  });

  it('a notice given meanwhile is not taken away with it', async () => {
    state = { state: 'due' };
    const page = await open();
    await page.press('Check now');
    await page.type('target', '90');
    await page.submit();
    await page.after(4_000);
    expect(page.text()).toContain('Rules saved.');
  });
});

describe('the card of a listing held because it is not new', () => {
  const HELD =
    'This listing reads as refurbished, and this watch does not ask for that, so no alert comes from it.';
  const listing = (alerts: WatchListingView['alerts'], role = 'tracked') =>
    ({
      ...{ listingId: 3, role, addedBy: 'discovery', url: 'https://shop.example.ca/products/w' },
      ...{ title: 'Widget', storeHost: 'shop.example.ca', trustTier: 'known', trustReasons: [] },
      ...{ condition: 'refurbished', conditionUnknown: false, alerts, currency: 'CAD' },
      price: { effective: cad(9_000), sticker: cad(9_000), observedAt: NEXT, observationId: 1 },
      ...{ freshness: 'current', otherCurrencyRead: null, availability: 'in' },
      ...{ availabilityAt: NEXT, lastObservedAt: NEXT, lastReadAt: NEXT, consecutiveErrors: 0 },
      ...{ lastError: null, nextCheckAt: null, variant: null, gone: null, goneRun: null },
      ...{ blocked: false, product: null, dropNotTold: null },
    }) as WatchListingView;
  const held = { can: false, reason: 'condition', says: 'refurbished' } as const;

  it('gives the reason, and asks for its alerts when the person does', async () => {
    listings = [listing(held)];
    const page = await open();
    expect(page.text()).toContain(HELD);
    expect(page.all('button').map((b) => b.text)).not.toContain('Follow');
    listings = [listing({ can: true })];
    await page.press('Alert me for this one too');
    expect(asked.filter((a) => a.method === 'POST').map((a) => a.path)).toEqual([
      '/watches/7/listings/3/track',
    ]);
    expect(page.text()).not.toContain(HELD);
    expect(page.text()).not.toContain('Alert me for this one too');
  });

  it('keeps the reason and the button when the press fails', async () => {
    listings = [listing(held)];
    const page = await open();
    vi.stubGlobal('fetch', async () => Response.json({}, { status: 503 }));
    await page.press('Alert me for this one too');
    expect(page.text()).toContain('HTTP 503');
    expect(page.text()).toContain(HELD);
    expect(page.text()).toContain('Alert me for this one too');
  });

  it.each([
    ['one that can alert', listing({ can: true })],
    ['one not confirmed', listing({ can: false, reason: 'unconfirmed' })],
    ['one no longer followed', listing(null, 'excluded')],
  ])('shows neither for %s', async (_name, given) => {
    listings = [given];
    const page = await open();
    expect(page.text()).toContain('Widget');
    expect(page.text()).not.toContain('no alert comes from it');
    expect(page.text()).not.toContain('Alert me for this one too');
  });
});

describe('"This is still my product" (P2-S18)', () => {
  const TAKE = 'This is still my product: use its prices';
  const BACK = 'This is not my product after all: stop using its prices';
  const card = (product: WatchListingView['product'], lastError: string | null) =>
    ({
      ...{
        listingId: 3,
        role: 'tracked',
        addedBy: 'user',
        url: 'https://shop.example.ca/products/w',
      },
      ...{ title: 'Widget', storeHost: 'shop.example.ca', trustTier: 'known', trustReasons: [] },
      ...{ condition: 'new', conditionUnknown: false, alerts: { can: true }, currency: 'CAD' },
      price: { effective: cad(9_000), sticker: cad(9_000), observedAt: NEXT, observationId: 1 },
      ...{ freshness: 'current', otherCurrencyRead: null, availability: 'in' },
      ...{ availabilityAt: NEXT, lastObservedAt: NEXT, lastReadAt: NEXT, consecutiveErrors: 0 },
      ...{ lastError, nextCheckAt: null, variant: null, gone: null, goneRun: null },
      ...{ blocked: false, product, dropNotTold: null },
    }) as WatchListingView;
  const REFUSED = card({ now: '900', refused: '700', taken: null, ended: null }, 'other_id_here');
  const TAKEN = card(
    { now: '700', refused: null, taken: { at: NEXT, before: '900' }, ended: null },
    null,
  );
  const posts = () => asked.filter((a) => a.method === 'POST');
  const said = (page: Awaited<ReturnType<typeof open>>) =>
    page
      .all('div')
      .filter((e) => e.props.role === 'status' && e.text !== '')
      .map((e) => e.text);
  const buttons = (page: Awaited<ReturnType<typeof open>>) => page.all('button').map((b) => b.text);
  beforeEach(() => {
    answers['/watches/7/listings/3/product'] = { changed: true, listing: TAKEN };
  });

  it('sends the two numbers the page shows, and says what it did', async () => {
    listings = [REFUSED];
    const page = await open();
    expect(buttons(page)).toContain(TAKE);
    expect(buttons(page)).not.toContain(BACK);
    listings = [TAKEN];
    await page.press(TAKE);
    expect(posts()).toEqual([
      { method: 'POST', path: '/watches/7/listings/3/product', body: { from: '900', to: '700' } },
    ]);
    expect(said(page)).toEqual([t.product.took]);

    expect(buttons(page)).not.toContain(TAKE);

    listings = [REFUSED];
    await page.press(BACK);
    expect(posts()[1]?.body).toEqual({ from: '700', to: '900' });
    expect(said(page)).toEqual([t.product.tookBack]);
  });

  it('says that nothing was changed where the page was old, and shows what is so now', async () => {
    listings = [REFUSED];
    const page = await open();
    answers['/watches/7/listings/3/product'] = { changed: false, listing: REFUSED };
    listings = [card({ now: '900', refused: null, taken: null, ended: null }, null)];
    await page.press(TAKE);
    expect(said(page)).toEqual([t.product.unchanged]);
    expect(buttons(page)).not.toContain(TAKE);
  });

  it('keeps the button while it works and when it fails', async () => {
    listings = [REFUSED];
    const page = await open();
    const button = () => page.all('button').find((b) => b.text === TAKE)?.props;
    expect(button()).toMatchObject({ 'aria-describedby': 'product-3-offer' });
    expect(button()?.['aria-disabled']).toBeUndefined();
    const letGo = slowly('POST');
    await page.press(TAKE);
    expect(button()).toMatchObject({ 'aria-disabled': true });
    expect(button()?.disabled).toBeUndefined();
    await page.press(TAKE);
    expect(posts()).toHaveLength(1);
    letGo();
    await page.after(0);
    vi.stubGlobal('fetch', async () => Response.json({}, { status: 503 }));
    await page.press(TAKE);
    expect(page.text()).toContain('HTTP 503');
    expect(button()?.['aria-disabled']).toBeUndefined();
  });
});

describe('a listing’s history', () => {
  const point = (observationId: number, effective: number, availability: string) => ({
    observationId,
    observedAt: `2026-11-20T09:0${observationId}:00.000Z`,
    currency: 'CAD',
    effective,
    sticker: effective,
    availability,
  });
  async function shown(points: readonly ReturnType<typeof point>[], today: number, before: number) {
    const at = (id: number) => ({
      observationId: id,
      observedAt: '',
      price: cad(points[id - 1]?.effective as number),
    });
    answers['/listings/3/history'] = { listingId: 3, currency: 'CAD', points };
    answers['/listings/3'] = {
      verdict: {
        label: null,
        today: today === 0 ? null : at(today),
        daysOfHistory: 1,
        lowestRecorded: at(before),
        median90d: null,
        unjudged: [],
      },
      verdictRefusal: null,
    };
    const page = await draw(() => <HistoryPanel listingId={3} />, pass);
    const names = page.all('dt').map((e) => e.text);
    return Object.fromEntries(names.map((n, i) => [n, page.all('dd')[i]?.text]));
  }

  it('shows the lowest price, and calls it in stock only where a read said so', async () => {
    expect(await shown([point(1, 1_000, 'in'), point(2, 800, 'in')], 2, 1)).toMatchObject({
      'Lowest price in stock': 'CA$8.00',
    });
    const unstated = await shown([point(1, 1_000, 'unknown'), point(2, 800, 'out')], 0, 1);
    expect(unstated).toMatchObject({ 'Lowest price, out-of-stock reads left out': 'CA$10.00' });
    expect(unstated).not.toHaveProperty('Lowest price in stock');
  });

  it('is the list whose labels wrap at half the width (styles.css, dl.facts.history)', async () => {
    // Its class only: there is no layout here, and vitest reads a stylesheet as empty.
    answers['/listings/3/history'] = { listingId: 3, currency: 'CAD', points: [] };
    const page = await draw(() => <HistoryPanel listingId={3} />, pass);
    expect(page.all('dl').map((e) => e.props.className)).toEqual(['facts history']);
  });

  it('its chart leaves the room its longest price needs', async () => {
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
      },
    );
    const measureText = (label: string) => ({ width: label.length * 7 });
    vi.stubGlobal('document', {
      createElement: () => ({ getContext: () => ({ measureText }) }),
    });
    const points = [point(1, 1_000, 'in'), point(2, 800, 'in')];
    await draw(() => <PriceChart points={points as never} currency="CAD" />, pass);
    const size = plots[0]?.axes[1]?.size as (plot: unknown, labels: string[]) => number;
    expect(size(null, ['CA$123,456.00'])).toBe(13 * 7 + 15);
    // Its legend: a price is "unknown" where a read had none, not where no point is pointed at.
    const price = plots[0]?.series[1] as {
      value: (plot: unknown, price: number | null, series: number, at: number | null) => string;
    };
    expect(price.value(null, null, 1, null)).toBe('--');
    expect(price.value(null, null, 1, 0)).toBe('unknown');
    expect(price.value(null, 800, 1, 1)).toBe('CA$8.00');
  });
});
