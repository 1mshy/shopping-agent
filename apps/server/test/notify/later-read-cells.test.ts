// Every pair of an alert and a later read of its listing, with the words of each (S§5.11, P2-S24):
// kind x stock x price x condition, and whether the watch takes that condition: 144 cells. The table
// is written by hand, sentence by sentence, against what the page of each cell can have said.
import { schema } from '@agentic-dasher/db';
import type { NotificationEvent } from '@agentic-dasher/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alertEventKey, buildMessage, loadAlertRecords } from '../../src/notify/index.ts';
import { PROFILE, seedAlertRecords, T0, TempDb } from './harness.ts';

type Row = typeof schema.priceObservation.$inferInsert;
type Cell = readonly [title: string, line: string];
const MIN = 60_000;
const TITLE = 'Sony WH-1000XM5 Wireless Noise Cancelling Headphones, Black';
const LINK = 'https://shop.example.ca/products/wh-1000xm5';

/** `@`: where and when the later read was made. `MAIN`: as if there were no later read. */
const AT = 'at shop.example.ca when read at 2026-11-17 09:42 UTC';
const OWN = 'This alert was for CA$399.99, read at 2026-11-17 09:29 UTC.';
const MAIN = 'MAIN';
const out: Cell = ['', 'Not found in stock @.'];
const wasOut: Cell = ['Was ', 'Not found in stock @.'];
const unfit = 'No price that fits this watch @: last listed as refurbished.';
const held: Cell = ['', unfit];
const wasHeld: Cell = ['Was ', unfit];
const plain = (line: string): Cell => ['', line];
const refurbished = (line: string): Cell => ['(refurbished)', line];

/** Columns: the same condition; another one, which the watch takes; another, which it does not; none stated. */
const COLUMNS = ['same', 'other', 'other, held', 'none'] as const;
type Line = readonly [Cell, Cell, Cell, Cell];
const every = (cell: Cell): Line => [cell, cell, cell, cell];

/** A price alert and a new listing. */
const ALERT: Record<string, Line> = {
  'in, same': [plain(MAIN), refurbished('CA$399.99 (refurbished) @.'), held, plain(MAIN)],
  'in, other': [
    plain('CA$350.00 @.'),
    refurbished('CA$350.00 (refurbished) @.'),
    held,
    plain('CA$350.00 @.'),
  ],
  'in, none': [
    plain('No price found @.'),
    plain('No price found @.'),
    held,
    plain('No price found @.'),
  ],
  'in, unproved': [
    plain(
      'The price at shop.example.ca had no certain currency when read at 2026-11-17 09:42 UTC.',
    ),
    refurbished(
      'The price at shop.example.ca had no certain currency when read at 2026-11-17 09:42 UTC.',
    ),
    held,
    plain(
      'The price at shop.example.ca had no certain currency when read at 2026-11-17 09:42 UTC.',
    ),
  ],
  'out, same': every(out),
  'out, other': every(out),
  'out, none': every(out),
  'out, unproved': every(out),
  'unknown, same': [
    plain(MAIN),
    refurbished('CA$399.99 (refurbished) @, stock not confirmed.'),
    held,
    plain(MAIN),
  ],
  'unknown, other': [
    plain('CA$350.00 @, stock not confirmed.'),
    refurbished('CA$350.00 (refurbished) @, stock not confirmed.'),
    held,
    plain('CA$350.00 @, stock not confirmed.'),
  ],
  'unknown, none': [
    plain('No price found @, stock not confirmed.'),
    plain('No price found @, stock not confirmed.'),
    held,
    plain('No price found @, stock not confirmed.'),
  ],
  'unknown, unproved': [
    plain(
      'The price at shop.example.ca had no certain currency when read at 2026-11-17 09:42 UTC, stock not confirmed.',
    ),
    refurbished(
      'The price at shop.example.ca had no certain currency when read at 2026-11-17 09:42 UTC, stock not confirmed.',
    ),
    held,
    plain(
      'The price at shop.example.ca had no certain currency when read at 2026-11-17 09:42 UTC, stock not confirmed.',
    ),
  ],
};

const RESTOCK: Record<string, Line> = {
  ...ALERT,
  'in, same': [plain(MAIN), refurbished('CA$399.99 (refurbished) @.'), wasHeld, plain(MAIN)],
  'in, other': [
    plain('CA$350.00 @.'),
    refurbished('CA$350.00 (refurbished) @.'),
    wasHeld,
    plain('CA$350.00 @.'),
  ],
  'in, none': [
    plain('In stock @; no price was found.'),
    plain('In stock @; no price was found.'),
    wasHeld,
    plain('In stock @; no price was found.'),
  ],
  'in, unproved': [
    plain('In stock @; its price had no certain currency.'),
    refurbished('In stock @; its price had no certain currency.'),
    wasHeld,
    plain('In stock @; its price had no certain currency.'),
  ],
  'out, same': every(wasOut),
  'out, other': every(wasOut),
  'out, none': every(wasOut),
  'out, unproved': every(wasOut),
  'unknown, same': [
    plain('CA$399.99 @, stock not confirmed.'),
    refurbished('CA$399.99 (refurbished) @, stock not confirmed.'),
    wasHeld,
    plain('CA$399.99 @, stock not confirmed.'),
  ],
  'unknown, other': withHeld(ALERT['unknown, other']),
  'unknown, none': withHeld(ALERT['unknown, none']),
  'unknown, unproved': withHeld(ALERT['unknown, unproved']),
};
function withHeld(line: Line | undefined): Line {
  const [same, other, , none] = line as Line;
  return [same, other, wasHeld, none];
}

const KINDS = {
  price_drop: ['Price alert', ALERT, 'Now CA$399.99 at shop.example.ca'],
  restock: ['Back in stock', RESTOCK, 'In stock at shop.example.ca for CA$399.99'],
  new_listing: ['New listing', ALERT, 'Now CA$399.99 at shop.example.ca'],
} as const;

const PRICES: Record<string, Partial<Row>> = {
  same: {},
  other: { effective: 35000 },
  // No reader stores this one in stock or not known (such a read fails); the words hold all the same.
  none: { effective: null },
  unproved: { currency: 'unknown', effective: null, sticker: null },
};
const CONDITIONS = {
  same: 'new',
  other: 'refurbished',
  'other, held': 'refurbished',
  none: 'unknown',
} as const;

const cells = Object.keys(KINDS).flatMap((kind) =>
  Object.keys(ALERT).flatMap((pair) => COLUMNS.map((condition) => ({ kind, pair, condition }))),
);

describe('the words of an alert with a later read', () => {
  const o = schema.priceObservation;
  let tmp: TempDb;
  let ids: { watchId: number; listingId: number; observationId: number };
  let own: Row;

  beforeAll(() => {
    tmp = new TempDb();
    const { watchId, listingId } = seedAlertRecords(tmp.db);
    const seeded = tmp.db.orm.select().from(o).get() as Row;
    const { id: _, ...row } = seeded;
    own = tmp.db.orm
      .insert(o)
      .values({ ...row, observedAt: new Date(T0 - MIN / 2).toISOString(), statedCondition: 'new' })
      .returning()
      .get();
    ids = { watchId, listingId, observationId: own.id as number };
    // A watch by name, which takes new goods only of a listing the lookup found.
    tmp.db.orm.update(schema.watch).set({ kind: 'query', input: 'Sony WH-1000XM5' }).run();
    tmp.db.orm
      .insert(schema.watchListing)
      .values({ profileId: PROFILE, watchId, listingId, role: 'tracked', addedBy: 'discovery' })
      .run();
  });
  afterAll(() => tmp.dispose());

  it('has 144 cells', () => expect(cells).toHaveLength(144));

  it.each(cells)('$kind | $pair | condition $condition', ({ kind: k, pair, condition }) => {
    const kind = k as keyof typeof KINDS;
    const [stock, price] = pair.split(', ') as ['in' | 'out' | 'unknown', string];
    const isHeld = condition === 'other, held';
    // Reads are never changed or deleted: each cell's is rolled back.
    tmp.db.exec('BEGIN');
    // The same page on the person's own link is never held.
    tmp.db.orm
      .update(schema.watchListing)
      .set({ addedBy: isHeld ? 'discovery' : 'user' })
      .run();
    const { id: _, ...row } = own;
    tmp.db.orm
      .insert(o)
      .values({
        ...row,
        observedAt: new Date(T0 + 12 * MIN).toISOString(),
        ...PRICES[price],
        availability: stock,
        statedCondition: CONDITIONS[condition],
      })
      .run();
    const key = alertEventKey({ kind, watchId: ids.watchId, observationId: ids.observationId });
    const event = { id: 1, profileId: PROFILE, createdAt: own.observedAt, kind, key, ...ids };
    const records = loadAlertRecords(
      tmp.db,
      event as Extract<NotificationEvent, { watchId: number }>,
      'to send',
    );
    const message = buildMessage(event as NotificationEvent, records, [], T0 + 15 * MIN);
    tmp.db.exec('ROLLBACK');

    const [head, table, main] = KINDS[kind];
    const [mark, line] = (table[pair] as Line)[COLUMNS.indexOf(condition)] as Cell;
    const title = mark === 'Was ' ? 'Was back in stock' : mark === '' ? head : `${head} ${mark}`;
    expect(message.title).toBe(`${title}: ${TITLE}`);
    expect(message.body).toBe(
      line === MAIN
        ? `${main}\nSticker price CA$449.99\nRead at 2026-11-17 09:29 UTC\n${LINK}`
        : `${line.replace('@', AT)} ${OWN}\n${LINK}`,
    );
    const said = message.alert?.laterRead;
    if (line === MAIN) expect(said).toBeUndefined();
    else {
      expect(said).toEqual({
        price:
          price === 'same' || price === 'other'
            ? { amountMinor: price === 'same' ? 39999 : 35000, currency: 'CAD' }
            : null,
        availability: stock,
        condition: condition === 'same' ? 'new' : condition === 'none' ? null : 'refurbished',
        fitsWatch: !isHeld,
        observedAt: '2026-11-17T09:42:00.000Z',
      });
    }
  });
});
