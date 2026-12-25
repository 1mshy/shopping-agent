// A message sent after a later read of the listing said something else (S§5.11, P2-S24): it leads with
// that read and tells the alert's own as past. Real SQLite file, the real pass, local receivers.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  alertEventKey,
  buildMessage,
  createChannelService,
  loadAlertRecords,
  recordEvent,
  runOutboxPass,
} from '../../src/notify/index.ts';
import type { SecretBox } from '../../src/secrets/index.ts';
import {
  FakeClock,
  FakeServer,
  PROFILE,
  type Scripted,
  seedAlertRecords,
  T0,
  TempDb,
  testSecrets,
} from './harness.ts';

const MIN = 60_000;
const LINK = 'https://shop.example.ca/products/wh-1000xm5';
const TITLE = 'Sony WH-1000XM5 Wireless Noise Cancelling Headphones, Black';
type Kind = 'price_drop' | 'restock';
type Row = typeof schema.priceObservation.$inferInsert;

let tmp: TempDb;
let clock: FakeClock;
let secrets: SecretBox;
let servers: FakeServer[];
/** The alert's own read: CA$399.99, in stock, at 09:29 UTC. */
let alert: { watchId: number; listingId: number; observationId: number };

beforeEach(() => {
  tmp = new TempDb();
  clock = new FakeClock();
  secrets = testSecrets();
  servers = [];
  const { watchId, listingId, observationIds } = seedAlertRecords(tmp.db);
  alert = { watchId, listingId, observationId: observationIds[0] as number };
});

afterEach(async () => {
  await Promise.all(servers.map((s) => s.stop()));
  tmp.dispose();
});

/** Another read of the listing, `min` minutes after 09:30: the alert's own but for `over`. */
function read(min: number, over: Partial<Row> = {}): number {
  const o = schema.priceObservation;
  const own = tmp.db.orm.select().from(o).where(eq(o.id, alert.observationId)).get();
  const { id: _, ...row } = own as Row;
  const observedAt = new Date(T0 + min * MIN).toISOString();
  return tmp.db.orm
    .insert(o)
    .values({ ...row, observedAt, ...over })
    .returning()
    .get().id;
}

function goneAt(min: number): void {
  const at = new Date(T0 + min * MIN).toISOString();
  tmp.db.orm.update(schema.listing).set({ goneAt: at }).run();
}

function record(kind: Kind = 'price_drop', watchId = alert.watchId) {
  const { listingId, observationId } = alert;
  const key = alertEventKey({ kind, watchId, observationId });
  const event = { kind, key, watchId, listingId, observationId };
  return recordEvent(tmp.db, { profileId: PROFILE, now: clock.now, event }).event;
}

async function channel(type: 'ntfy' | 'webhook', script: Scripted[] = []): Promise<FakeServer> {
  const s = await new FakeServer(script).start();
  servers.push(s);
  const config = type === 'ntfy' ? { serverUrl: s.url, topic: 'alerts' } : { url: s.url };
  createChannelService({ db: tmp.db, secrets, now: clock.now }).create(PROFILE, {
    type,
    name: type,
    config,
  });
  return s;
}

/** Runs one pass `min` minutes after 09:30. */
async function passAt(min: number): Promise<void> {
  clock.ms = T0 + min * MIN;
  await runOutboxPass({ db: tmp.db, secrets, now: clock.now, sleep: clock.sleep });
}

const bodies = (s: FakeServer) => s.accepted().map((r) => JSON.parse(r.body));

const OWN = 'This alert was for CA$399.99, read at 2026-11-17 09:29 UTC.';
const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' });

describe('a later read that said something else', () => {
  const at = '2026-11-17T09:42:00.000Z';
  const when = 'at shop.example.ca when read at 2026-11-17 09:42 UTC.';
  const cases: [string, Partial<Row>, string, object, string][] = [
    ['a lower price', { effective: 35000 }, `CA$350.00 ${when}`, { price: cad(35000) }, 'Back'],
    ['a higher price', { effective: 44999 }, `CA$449.99 ${when}`, { price: cad(44999) }, 'Back'],
    [
      'the same digits in another currency',
      { currency: 'USD' },
      `US$399.99 ${when}`,
      { price: { amountMinor: 39999, currency: 'USD' } },
      'Back',
    ],
    ['no price', { effective: null }, `No price found ${when}`, { price: null }, 'Back'],
    [
      'a price in no known currency',
      { currency: 'unknown', effective: null, sticker: null },
      `No price found ${when}`,
      { price: null },
      'Back',
    ],
    [
      'out of stock at the same price',
      { availability: 'out' },
      `Not found in stock ${when}`,
      { price: cad(39999), availability: 'out' },
      'Was back',
    ],
    [
      'stock not known',
      { availability: 'unknown', effective: 35000 },
      `Not found in stock ${when}`,
      { price: cad(35000), availability: 'unknown' },
      'Was back',
    ],
  ];

  describe.each(['price_drop', 'restock'] as const)('%s', (kind) => {
    it.each(cases)('%s leads, and the alert is past', async (_, over, lead, laterRead, back) => {
      const hook = await channel('webhook');
      const phone = await channel('ntfy');
      record(kind);
      read(12, over);
      await passAt(15);
      const title = `${kind === 'restock' ? `${back} in stock` : 'Price alert'}: ${TITLE}`;
      const text = `${lead} ${OWN}\n${LINK}`;
      expect(bodies(phone)).toEqual([
        { topic: 'alerts', title, message: text, priority: 4, click: LINK },
      ]);
      const [body] = bodies(hook);
      expect(body).toMatchObject({ title, text });
      // The alert's own figures stay what the alert was recorded for.
      expect(body.alert.price).toEqual(cad(39999));
      expect(body.alert.observedAt).toBe('2026-11-17T09:29:00.000Z');
      expect(body.alert.laterRead).toEqual({ availability: 'in', observedAt: at, ...laterRead });
    });

    it('a page gone since leads, also after a later read', async () => {
      const hook = await channel('webhook');
      record(kind);
      read(12, { effective: 35000 });
      goneAt(2000);
      await passAt(2010);
      const [body] = bodies(hook);
      expect(body.title).toBe(
        `${kind === 'restock' ? 'Was back in stock' : 'Price alert'}: ${TITLE}`,
      );
      expect(body.text).toBe(`The page was gone at 2026-11-18 18:50 UTC. ${OWN}\n${LINK}`);
      expect(body.alert.laterRead).toEqual({
        price: null,
        availability: 'unknown',
        observedAt: '2026-11-18T18:50:00.000Z',
      });
    });
  });

  it('is itself worded as past once it is more than an hour old', async () => {
    const hook = await channel('webhook', [{ status: 401 }]);
    const phone = await channel('ntfy');
    record();
    read(12, { effective: 35000 });
    await passAt(72);
    expect(bodies(hook)).toEqual([]);
    expect(bodies(phone)[0].message).toBe(`CA$350.00 ${when} ${OWN}\n${LINK}`);
    record('restock');
    await passAt(73);
    expect(bodies(phone)[1].message).toBe(
      `CA$350.00 ${when} It may have changed since. ${OWN}\n${LINK}`,
    );
  });

  it('is told where the alert itself had no price', async () => {
    const phone = await channel('ntfy');
    alert.observationId = read(-0.5, { effective: null });
    record('restock');
    read(12, { effective: 35000 });
    await passAt(15);
    expect(bodies(phone)[0].message).toBe(
      `CA$350.00 ${when} This alert was for a read with no price, read at 2026-11-17 09:29 UTC.\n${LINK}`,
    );
  });

  it("is the listing's: each of two watches is told of it", async () => {
    const w = schema.watch;
    const own = tmp.db.orm.select().from(w).where(eq(w.id, alert.watchId)).get();
    const { id: _, ...row } = own as typeof w.$inferInsert;
    const other = tmp.db.orm
      .insert(w)
      .values({ ...row, dedupeKey: 'another' })
      .returning()
      .get().id;
    const phone = await channel('ntfy');
    record();
    record('price_drop', other);
    read(12, { effective: 44999 });
    await passAt(15);
    const text = `CA$449.99 ${when} ${OWN}\n${LINK}`;
    expect(bodies(phone).map((b) => b.message)).toEqual([text, text]);
  });

  it('changes the words between two tries, and not the key', async () => {
    const no: Scripted = { status: 503 };
    const hook = await channel('webhook', [no, no, no, no]);
    record();
    await passAt(1);
    read(12, { effective: 44999 });
    await passAt(15);
    expect(hook.received).toHaveLength(5);
    expect(new Set(hook.received.map((r) => r.headers['idempotency-key'])).size).toBe(1);
    expect(JSON.parse(hook.received[3]?.body ?? '').text).toMatch(/^Now CA\$399\.99 /);
    expect(JSON.parse(hook.received[4]?.body ?? '').text).toMatch(/^CA\$449\.99 at .* was for/);
  });

  it.each(['ntfy', 'webhook'] as const)(
    '%s: a long shop name and a long title cut neither price nor time',
    async (type) => {
      const host = `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example`;
      const url = `https://${host}/products/${'x'.repeat(1500)}`;
      tmp.db.orm.update(schema.store).set({ host, trustTier: 'caution' }).run();
      tmp.db.orm
        .update(schema.listing)
        .set({ title: 'É'.repeat(500), urlCanonical: url })
        .run();
      const s = await channel(type);
      record('restock');
      read(12, { sticker: 123_456_789, effective: 123_456_789 });
      await passAt(80);
      const [body] = bodies(s);
      const text: string = type === 'ntfy' ? body.message : body.text;
      expect(text.split('\n')).toEqual([
        `CA$1,234,567.89 at ${host} when read at 2026-11-17 09:42 UTC. It may have changed since. ${OWN}`,
        `Caution: ${host} has a low trust rating. Check the store before buying.`,
        url,
      ]);
      // ntfy takes 4,096 bytes; past that it makes the text an attachment.
      expect(Buffer.byteLength(text)).toBeLessThan(4096);
      expect(body.title).toBe(`Back in stock: ${'É'.repeat(99)}…`);
    },
  );
});

describe('today’s words stay', () => {
  const soon = (kind: Kind) =>
    `${kind === 'restock' ? 'In stock at shop.example.ca for CA$399.99' : 'Now CA$399.99 at shop.example.ca'}\nSticker price CA$449.99\nRead at 2026-11-17 09:29 UTC\n${LINK}`;
  const late = (kind: Kind) =>
    `${kind === 'restock' ? 'In stock at shop.example.ca for CA$399.99' : 'CA$399.99 at shop.example.ca'} when read at 2026-11-17 09:29 UTC, 2 hours before this message was sent; ${kind === 'restock' ? 'stock and price' : 'the price'} may have changed since.\nSticker price CA$449.99\n${LINK}`;
  const cases: [string, () => void][] = [
    ['no later read', () => {}],
    ['a later read that says the same', () => read(12)],
    [
      'the same again after another price',
      () => {
        read(5, { effective: 44999 });
        read(12);
      },
    ],
    ['a later read a search made', () => read(12, { effective: 44999, origin: 'search' })],
    // A clock set back: the row is written after the alert's, its read is older.
    ['a read stored later and made earlier', () => read(-30, { effective: 44999 })],
    ['a read of the same time', () => read(-1, { effective: 44999, availability: 'out' })],
    ['a page gone before the read', () => goneAt(-2)],
  ];
  describe.each(['price_drop', 'restock'] as const)('%s', (kind) => {
    it.each(cases)('%s', async (_, then) => {
      const hook = await channel('webhook');
      record(kind);
      then();
      await passAt(15);
      const [body] = bodies(hook);
      expect(body.text).toBe(soon(kind));
      expect(body.title).toBe(`${kind === 'restock' ? 'Back in stock' : 'Price alert'}: ${TITLE}`);
      expect(body.alert).not.toHaveProperty('laterRead');
    });

    it.each(cases)('%s, sent over an hour after the read', async (_, then) => {
      const hook = await channel('webhook');
      record(kind);
      then();
      await passAt(125);
      expect(bodies(hook)[0].text).toBe(late(kind));
      expect(bodies(hook)[0].alert).not.toHaveProperty('laterRead');
    });

    it('and the feed says what was read for the alert, whatever came later', () => {
      const event = record(kind) as Parameters<typeof loadAlertRecords>[1];
      const entry = () => buildMessage(event, loadAlertRecords(tmp.db, event));
      const before = entry();
      read(12, { effective: 35000, availability: 'out' });
      goneAt(2000);
      expect(entry()).toEqual(before);
    });
  });

  it('two reads without a price say the same, whatever currency they name', async () => {
    const phone = await channel('ntfy');
    alert.observationId = read(-0.5, { effective: null });
    record('restock');
    read(12, { effective: null, sticker: null, currency: 'unknown' });
    await passAt(15);
    expect(bodies(phone)[0].message).toMatch(/^In stock at shop\.example\.ca; no price was read\./);
  });
});
