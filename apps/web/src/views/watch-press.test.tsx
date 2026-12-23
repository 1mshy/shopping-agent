// The watch page while a person types and presses (P2-V1): what they typed is never lost to a page
// that is read again, "Check now" asks about this watch, and its notice goes when the page is new.
// And a listing's history as it is shown, with the room its chart leaves for the prices.
import type { WatchDetail, WatchListingView, WatchView } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoryPanel } from './History.tsx';
import { draw } from './hands.ts';
import PriceChart from './PriceChart.tsx';
import { Rules, WatchDetailView } from './WatchDetail.tsx';

vi.mock('react', async (original) => ({
  ...(await original<object>()),
  ...(await import('./hands.ts')).hooks,
}));
const plots = vi.hoisted(() => [] as { axes: { size?: unknown }[] }[]);
vi.mock('uplot', () => ({
  default: class {
    width = 600;
    constructor(options: { axes: { size?: unknown }[] }) {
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
      watch = { ...watch, rules: { ...watch.rules, ...body } };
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
      () => <Rules watch={watch} listings={[read]} marketCurrency="CAD" onSaved={() => {}} />,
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
      // Typed back as it stood, it is the saved target again.
      await page.type('target', '60.00');
      expect(label(page)).toBe('Target price (CAD)');
      expect(page.text()).toContain(NEVER);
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
      blocked: false,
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
  });
});
