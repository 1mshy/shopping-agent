// A message sent after a later read of the listing said something else (S§5.11, P2-S24): it leads with
// that read and tells the alert's own as past. Real SQLite file, the real pass, local receivers.
import { MATCHER_VERSION, specFingerprint } from '@agentic-dasher/core';
import { schema, writeVerdict } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  alertEventKey,
  buildMessage,
  createChannelService,
  loadAlertRecords,
  recordEvent,
  runOutboxPass,
} from '../../src/notify/index.ts';
import type { SecretBox } from '../../src/secrets/index.ts';
import { askedOf, verdictKeys } from '../../src/sweep/identity.ts';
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
  /** What a price alert says, and a restock, whose listing is still in stock. */
  const NO_PRICE = {
    price_drop: `No price found ${when}`,
    restock: 'In stock at shop.example.ca when read at 2026-11-17 09:42 UTC; no price was found.',
  };
  const UNPROVED = {
    price_drop:
      'The price at shop.example.ca had no certain currency when read at 2026-11-17 09:42 UTC.',
    restock:
      'In stock at shop.example.ca when read at 2026-11-17 09:42 UTC; its price had no certain currency.',
  };
  const cases: [string, Partial<Row>, string | typeof NO_PRICE, object, string][] = [
    ['a lower price', { effective: 35000 }, `CA$350.00 ${when}`, { price: cad(35000) }, 'Back'],
    ['a higher price', { effective: 44999 }, `CA$449.99 ${when}`, { price: cad(44999) }, 'Back'],
    [
      'the same digits in another currency',
      { currency: 'USD' },
      `US$399.99 ${when}`,
      { price: { amountMinor: 39999, currency: 'USD' } },
      'Back',
    ],
    ['no price', { effective: null }, NO_PRICE, { price: null }, 'Back'],
    [
      'a price in no known currency',
      { currency: 'unknown', effective: null, sticker: null },
      UNPROVED,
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
      'stock not known, at another price',
      { availability: 'unknown', effective: 35000 },
      'CA$350.00 at shop.example.ca when read at 2026-11-17 09:42 UTC, stock not confirmed.',
      { price: cad(35000), availability: 'unknown' },
      'Back',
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
      const text = `${typeof lead === 'string' ? lead : lead[kind]} ${OWN}\n${LINK}`;
      expect(bodies(phone)).toEqual([
        { topic: 'alerts', title, message: text, priority: 4, click: LINK },
      ]);
      const [body] = bodies(hook);
      expect(body).toMatchObject({ title, text });
      // The alert's own figures stay what the alert was recorded for.
      expect(body.alert.price).toEqual(cad(39999));
      expect(body.alert.observedAt).toBe('2026-11-17T09:29:00.000Z');
      expect(body.alert.laterRead).toEqual({
        ...{ availability: 'in', condition: null, fitsWatch: true, observedAt: at },
        ...laterRead,
      });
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
        condition: null,
        fitsWatch: true,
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

describe('a later read of another condition', () => {
  const at = 'at shop.example.ca when read at 2026-11-17 09:42 UTC';
  /** The alert's own read, once more with what it said of the condition. */
  const own = (over: Partial<Row>) => {
    alert.observationId = read(-0.5, over);
  };
  /** The id of a title that a read of the listing gave. */
  const titled = (title: string) =>
    tmp.db.orm
      .insert(schema.listingTitle)
      .values({ listingId: alert.listingId, title })
      .returning()
      .get().id;
  /** A watch by name, on a listing that the lookup found. */
  function byName(addedBy: 'discovery' | 'user' = 'discovery'): void {
    const { watchId, listingId } = alert;
    tmp.db.orm.update(schema.watch).set({ kind: 'query', input: 'Sony WH-1000XM5' }).run();
    tmp.db.orm
      .insert(schema.watchListing)
      .values({ profileId: PROFILE, watchId, listingId, role: 'tracked', addedBy })
      .run();
  }
  async function sent(kind: Kind = 'price_drop') {
    const hook = await channel('webhook');
    record(kind);
    await passAt(15);
    const [body] = bodies(hook);
    return { title: body.title, first: body.text.split('\n')[0], alert: body.alert };
  }

  it('names each condition by its own price where the alert’s was not new', async () => {
    own({ statedCondition: 'refurbished' });
    read(12, { effective: 44999, statedCondition: 'new' });
    const { title, first, alert: a } = await sent();
    expect(title).toBe(`Price alert (new): ${TITLE}`);
    expect(first).toBe(
      `CA$449.99 (new) ${at}. This alert was for CA$399.99 (refurbished), read at 2026-11-17 09:29 UTC.`,
    );
    expect(a.laterRead).toMatchObject({ condition: 'new', fitsWatch: true });
  });

  it('puts the alert’s condition on no read that states none', async () => {
    own({ statedCondition: 'refurbished' });
    read(12, { effective: 35000, statedCondition: 'unknown' });
    const { title, first, alert: a } = await sent();
    expect(title).toBe(`Price alert: ${TITLE}`);
    expect(first).toBe(
      `CA$350.00 ${at}. This alert was for CA$399.99 (refurbished), read at 2026-11-17 09:29 UTC.`,
    );
    expect(a.laterRead.condition).toBeNull();
  });

  it('says once what both reads said', async () => {
    own({ statedCondition: 'refurbished' });
    read(12, { effective: 35000, statedCondition: 'refurbished' });
    const { title, first } = await sent();
    expect(title).toBe(`Price alert (refurbished): ${TITLE}`);
    expect(first).toBe(`CA$350.00 ${at}. ${OWN}`);
  });

  it('says "used" of the read whose page states it, and "new" of the one after', async () => {
    own({ statedCondition: 'used' });
    read(12, { effective: 44999, statedCondition: 'new' });
    const { title, first } = await sent();
    expect(title).toBe(`Price alert (new): ${TITLE}`);
    expect(first).toBe(
      `CA$449.99 (new) ${at}. This alert was for CA$399.99 (used), read at 2026-11-17 09:29 UTC.`,
    );
  });

  it('puts no older read’s condition on the last one', async () => {
    own({ statedCondition: 'new' });
    read(5, { effective: 30000, statedCondition: 'refurbished' });
    read(12, { effective: 35000, statedCondition: 'unknown' });
    const { title, first } = await sent();
    expect(title).toBe(`Price alert: ${TITLE}`);
    expect(first).toBe(`CA$350.00 ${at}. ${OWN}`);
  });

  it('nor an older read’s title', async () => {
    own({ statedCondition: 'new' });
    read(5, { statedTitleId: titled('Sony WH-1000XM5 (Refurbished)') });
    read(12, { effective: 35000, statedCondition: 'unknown' });
    const { title, first, alert: a } = await sent();
    expect(title).toBe(`Price alert: ${TITLE}`);
    expect(first).toBe(`CA$350.00 ${at}. ${OWN}`);
    expect(a.laterRead.condition).toBeNull();
  });

  it('takes it from the title that read gave, also beside a page that states new', async () => {
    own({ statedCondition: 'new' });
    const statedTitleId = titled('Sony WH-1000XM5 (Refurbished)');
    read(12, { effective: 35000, statedCondition: 'new', statedTitleId });
    const { title, first } = await sent();
    expect(title).toBe(`Price alert (refurbished): ${TITLE}`);
    expect(first).toBe(`CA$350.00 (refurbished) ${at}. ${OWN}`);
  });

  it('calls nothing new that the listing’s own title says is not', async () => {
    tmp.db.orm.update(schema.listing).set({ title: 'Sony WH-1000XM5 Refurbished' }).run();
    own({ statedCondition: 'new' });
    read(12, { effective: 35000, statedCondition: 'new' });
    const { title, first, alert: a } = await sent();
    expect(title).toBe('Price alert: Sony WH-1000XM5 Refurbished');
    expect(first).toMatch(/^CA\$350\.00 at /);
    // The words say nothing of it; a program is given what the page stated.
    expect(a.laterRead.condition).toBe('new');
  });

  describe('that the watch does not take', () => {
    const unfit = `No price that fits this watch ${at}: last listed as refurbished.`;

    it.each([
      ['price_drop', 'Price alert'],
      ['restock', 'Was back in stock'],
    ] as const)('%s: its price does not lead, and a program is told', async (kind, head) => {
      byName();
      own({ statedCondition: 'new' });
      read(12, { effective: 5000, statedCondition: 'refurbished' });
      const { title, first, alert: a } = await sent(kind);
      expect(title).toBe(`${head}: ${TITLE}`);
      expect(first).toBe(`${unfit} ${OWN}`);
      expect(a.laterRead).toEqual({
        price: cad(5000),
        availability: 'in',
        condition: 'refurbished',
        fitsWatch: false,
        observedAt: '2026-11-17T09:42:00.000Z',
      });
    });

    // A page that states used goods, and no grade (P2-C4).
    it.each([
      ['used', null, 'used'],
      ['open box, as its title says', 'Sony WH-1000XM5 (Open Box)', 'open box'],
    ])('is last listed as %s', async (_, title, says) => {
      byName();
      own({ statedCondition: 'new' });
      const statedTitleId = title === null ? null : titled(title);
      read(12, { effective: 5000, statedCondition: 'used', statedTitleId });
      const { first, alert: a } = await sent();
      expect(first).toBe(`No price that fits this watch ${at}: last listed as ${says}. ${OWN}`);
      expect(a.laterRead).toMatchObject({
        condition: title === null ? 'used' : 'open_box',
        fitsWatch: false,
      });
    });

    it.each([
      ['an earlier read’s title', true],
      ['its stored title', false],
    ])('is open box where the used read gave no title and %s says so', async (_, byRead) => {
      byName();
      own({ statedCondition: 'new' });
      const title = 'Sony WH-1000XM5 (Open Box)';
      if (byRead) read(5, { statedCondition: 'unknown', statedTitleId: titled(title) });
      else tmp.db.orm.update(schema.listing).set({ title }).run();
      read(12, { effective: 5000, statedCondition: 'used', statedTitleId: null });
      expect((await sent()).first).toBe(
        `No price that fits this watch ${at}: last listed as open box. ${OWN}`,
      );
    });

    it('is used again once a newer title no longer says open box', async () => {
      byName();
      own({ statedCondition: 'new' });
      read(5, { statedCondition: 'used', statedTitleId: titled('Sony WH-1000XM5 (Open Box)') });
      const statedTitleId = titled('Sony WH-1000XM5');
      read(12, { effective: 5000, statedCondition: 'used', statedTitleId });
      expect((await sent()).first).toBe(
        `No price that fits this watch ${at}: last listed as used. ${OWN}`,
      );
    });

    it('also where only an older read or the title said so', async () => {
      byName();
      own({ statedCondition: 'new' });
      read(5, { effective: 5000, statedCondition: 'refurbished' });
      read(12, { statedCondition: 'unknown' });
      const { first, alert: a } = await sent();
      expect(first).toBe(`${unfit} ${OWN}`);
      expect(a.laterRead).toMatchObject({ condition: null, fitsWatch: false });
    });

    // Two reads, each with the condition it stated and the title it gave; then one with a plain title.
    it.each([
      [
        'a title between',
        ['new', 'Sony (Open Box)'],
        ['unknown', 'Sony (Refurbished)'],
        'refurbished',
      ],
      ['a title after used', ['used', 'Sony'], ['unknown', 'Sony (Open Box)'], 'open box'],
      ['a title after refurbished', ['refurbished', null], ['unknown', 'Sony (Used)'], 'used'],
      ['used after a title', ['unknown', 'Sony (Open Box)'], ['used', 'Sony'], 'used'],
    ] as const)('is last listed as %s says, not a plain title later', async (_, one, two, says) => {
      byName();
      tmp.db.orm.update(schema.listing).set({ title: 'Sony WH-1000XM5 Refurbished' }).run();
      own({ statedCondition: 'new' });
      const plain = titled('Sony');
      const idOf = (title: string | null) =>
        title === 'Sony' ? plain : title === null ? null : titled(title);
      read(5, { statedCondition: one[0], statedTitleId: idOf(one[1]) });
      read(8, { statedCondition: two[0], statedTitleId: idOf(two[1]) });
      read(12, { effective: 5000, statedCondition: 'unknown', statedTitleId: plain });
      expect((await sent()).first).toBe(
        `No price that fits this watch ${at}: last listed as ${says}. ${OWN}`,
      );
    });

    // Few silent reads are looked at one by one, many are passed over in one look (rows.ts).
    it.each([
      [1, 'title'],
      [25, 'title'],
      [25, 'page'],
    ] as const)(
      'is the listing’s own newest word, %i silent reads after its %s said it',
      async (silent, by) => {
        byName();
        const { listing } = schema;
        tmp.db.orm.update(listing).set({ title: 'Sony WH-1000XM5 Refurbished' }).run();
        own({ statedCondition: 'new' });
        const { id: _, ...row } = tmp.db.orm.select().from(listing).get() as { id: number };
        const twin = { ...row, urlCanonical: `${LINK}-2` } as typeof listing.$inferInsert;
        const other = tmp.db.orm.insert(listing).values(twin).returning().get().id;
        read(6, { statedCondition: 'unknown', statedTitleId: titled('Sony (Refurbished)') });
        // Read at the same time and stored after it: the newer. Older, though stored last: a clock set back.
        read(
          6,
          by === 'page'
            ? { statedCondition: 'open_box' }
            : { statedCondition: 'unknown', statedTitleId: titled('Sony (Open Box)') },
        );
        read(4, { statedCondition: 'for_parts' });
        read(7, { listingId: other, statedCondition: 'refurbished' });
        const statedTitleId = titled('Sony');
        for (let i = 0; i < silent; i++)
          read(8 + i / 10, { statedCondition: 'unknown', statedTitleId });
        read(12, { effective: 5000, statedCondition: 'unknown', statedTitleId });
        expect((await sent()).first).toBe(
          `No price that fits this watch ${at}: last listed as open box. ${OWN}`,
        );
      },
    );

    /** An older title holds it, and its page has stated new since. */
    const only = `No price that fits this watch ${at}.`;
    const refurbishedTitle = () => titled('Sony WH-1000XM5 (Refurbished)');

    it.each([
      ['price_drop', 'Price alert'],
      ['restock', 'Was back in stock'],
    ] as const)(
      '%s: is not listed as what an older title said once it states new',
      async (kind, head) => {
        byName();
        own({ statedCondition: 'new' });
        read(5, { effective: 5000, statedCondition: 'unknown', statedTitleId: refurbishedTitle() });
        read(12, { effective: 4500, statedCondition: 'new' });
        const { title, first, alert: a } = await sent(kind);
        expect(title).toBe(`${head}: ${TITLE}`);
        expect(first).toBe(`${only} ${OWN}`);
        expect(a.laterRead).toMatchObject({ price: cad(4500), condition: 'new', fitsWatch: false });
      },
    );

    it('nor by a last read that says nothing after it', async () => {
      byName();
      own({ statedCondition: 'new' });
      read(5, { statedCondition: 'unknown', statedTitleId: refurbishedTitle() });
      read(8, { statedCondition: 'new' });
      read(12, { effective: 4500, statedCondition: 'unknown' });
      const { first, alert: a } = await sent();
      expect(first).toBe(`${only} ${OWN}`);
      expect(a.laterRead).toMatchObject({ condition: null, fitsWatch: false });
    });

    it.each([
      ['the title came after the page stated new', 5, 'unknown'],
      ['the title came with a page that states new', 5, 'new'],
      ['the title came in the last read', 12, 'new'],
    ] as const)('is where %s', async (_, min, statedCondition) => {
      byName();
      own({ statedCondition: 'new' });
      read(min, { effective: 4500, statedCondition, statedTitleId: refurbishedTitle() });
      if (min < 12) read(12, { effective: 4500, statedCondition: 'unknown' });
      expect((await sent()).first).toBe(`${unfit} ${OWN}`);
    });

    it('is where the stored title alone says so', async () => {
      byName();
      tmp.db.orm.update(schema.listing).set({ title: 'Sony WH-1000XM5 Refurbished' }).run();
      own({ statedCondition: 'unknown' });
      read(12, { effective: 4500, statedCondition: 'unknown' });
      expect((await sent()).first).toBe(`${unfit} ${OWN}`);
    });

    it.each(['a search', 'another product’s time'])(
      'is where only a read of %s states new since',
      async (whose) => {
        byName();
        own({ statedCondition: 'unknown' });
        read(5, { statedCondition: 'unknown', statedTitleId: refurbishedTitle() });
        read(8, { statedCondition: 'new', ...(whose === 'a search' ? { origin: 'search' } : {}) });
        read(12, { effective: 4500, statedCondition: 'unknown' });
        if (whose !== 'a search') {
          const [from, to] = [7, 9].map((min) => new Date(T0 + min * MIN).toISOString());
          const otherProduct = {
            apart: { from, to },
          } as typeof schema.listing.$inferInsert.otherProduct;
          tmp.db.orm.update(schema.listing).set({ otherProduct }).run();
        }
        expect((await sent()).first).toBe(`${unfit} ${OWN}`);
      },
    );

    it('a page gone since is not said to fit', async () => {
      byName();
      own({ statedCondition: 'new' });
      read(5, { effective: 5000, statedCondition: 'refurbished' });
      goneAt(12);
      const { first, alert: a } = await sent();
      expect(first).toBe(`The page was gone at 2026-11-17 09:42 UTC. ${OWN}`);
      expect(a.laterRead).toMatchObject({ price: null, condition: null, fitsWatch: false });
    });

    it('out of stock comes first', async () => {
      byName();
      own({ statedCondition: 'new' });
      read(12, { effective: 5000, statedCondition: 'refurbished', availability: 'out' });
      const { first, alert: a } = await sent('restock');
      expect(first).toBe(`Not found in stock ${at}. ${OWN}`);
      expect(a.laterRead.fitsWatch).toBe(false);
    });

    it.each(['the person’s own link', 'a listing the person said is right'])(
      'is taken on %s',
      async (which) => {
        byName(which === 'the person’s own link' ? 'user' : 'discovery');
        const { listing, store, watch } = schema;
        if (which !== 'the person’s own link') {
          const w = tmp.db.orm.select().from(watch).get() as typeof watch.$inferSelect;
          const l = tmp.db.orm.select().from(listing).get() as typeof listing.$inferSelect;
          const s = tmp.db.orm.select().from(store).get() as typeof store.$inferSelect;
          // Whatever matcher it was made under.
          writeVerdict(tmp.db, {
            specFp: specFingerprint(askedOf(w)),
            listingFp: verdictKeys(l, s).primary,
            relation: 'exact',
            differingAttrs: [],
            decidedBy: 'person',
            matcherVersion: '0.0.1',
            promptVersion: null,
            modelId: null,
            decidedAt: '2026-11-17T09:00:00.000Z',
          });
        }
        own({ statedCondition: 'new' });
        read(12, { effective: 5000, statedCondition: 'refurbished' });
        const { first, alert: a } = await sent();
        expect(first).toBe(`CA$50.00 (refurbished) ${at}. ${OWN}`);
        expect(a.laterRead.fitsWatch).toBe(true);
      },
    );
  });
});

describe('what was stored since cannot be judged', () => {
  /** A verdict of the watch and the listing that the table takes and its reader does not. */
  function unreadable(bad: { relation: string; differing: string }): void {
    const { listing, store, watch, watchListing } = schema;
    const { watchId, listingId } = alert;
    tmp.db.orm.update(watch).set({ kind: 'query', input: 'Sony WH-1000XM5' }).run();
    const link = { profileId: PROFILE, watchId, listingId, role: 'tracked' as const };
    tmp.db.orm
      .insert(watchListing)
      .values({ ...link, addedBy: 'discovery' })
      .run();
    const w = tmp.db.orm.select().from(watch).get() as typeof watch.$inferSelect;
    const l = tmp.db.orm.select().from(listing).get() as typeof listing.$inferSelect;
    const s = tmp.db.orm.select().from(store).get() as typeof store.$inferSelect;
    tmp.db.exec(`insert into match_verdict
      (spec_fp, listing_fp, relation, differing_attrs_json, decided_by, matcher_version, decided_at)
      values ('${specFingerprint(askedOf(w))}', '${verdictKeys(l, s).primary}', '${bad.relation}',
      '${bad.differing}', 'rules', '${MATCHER_VERSION}', '2026-11-17T09:00:00.000Z')`);
  }
  /** What is written to stderr meanwhile. */
  async function logged(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      lines.push(String(text));
      return true;
    });
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return lines.map((line) => JSON.parse(line));
  }
  const pass = (min: number, onError: (error: unknown) => void) => {
    clock.ms = T0 + min * MIN;
    return runOutboxPass({ db: tmp.db, secrets, now: clock.now, sleep: clock.sleep, onError });
  };
  const BAD = [
    { relation: 'exact', differing: '["zzcolour"]' },
    { relation: 'zzsibling', differing: '[]' },
  ];

  describe.each(BAD)('$relation $differing', (bad) => {
    it.each([
      ['another price', { effective: 35000 }],
      ['the same price', {}],
      ['out of stock', { availability: 'out' }],
    ] as const)('%s: the alert goes out in its own read’s words', async (_, over) => {
      const hook = await channel('webhook');
      const phone = await channel('ntfy');
      const { id } = record();
      read(12, over);
      unreadable(bad);
      const errors: unknown[] = [];
      let accepted = 0;
      const lines = await logged(async () => {
        accepted = (await pass(15, (e) => errors.push(e))).accepted;
      });
      expect({ accepted, errors }).toEqual({ accepted: 3, errors: [] });
      const text = `Now CA$399.99 at shop.example.ca\nSticker price CA$449.99\nRead at 2026-11-17 09:29 UTC\n${LINK}`;
      expect(bodies(phone)[0]).toMatchObject({ title: `Price alert: ${TITLE}`, message: text });
      expect(bodies(hook)[0].text).toBe(text);
      expect(bodies(hook)[0].alert).not.toHaveProperty('laterRead');
      // One line for each of the three deliveries, which quotes nothing that is stored.
      expect(lines).toHaveLength(3);
      for (const line of lines) {
        expect(line).toMatchObject({ event: 'later_read_not_judged', source: 'notify' });
        expect(line).toMatchObject({ eventId: id, watchId: alert.watchId, error: 'ZodError' });
        expect(JSON.stringify(line)).not.toMatch(/zz|Sony|shop\.example/);
      }
    });
  });

  it('over an hour after the read, its price is worded as past', async () => {
    const phone = await channel('ntfy');
    record();
    read(12, { effective: 35000 });
    unreadable(BAD[0] as (typeof BAD)[number]);
    await logged(() => pass(125, () => {}));
    expect(bodies(phone)[0].message).toMatch(
      /^CA\$399\.99 at .* 2 hours before this message was sent; the price may have changed since\./,
    );
  });

  it('a fault in the alert’s own records still shows', async () => {
    const phone = await channel('ntfy');
    record();
    read(12, { effective: 35000 });
    tmp.db.exec('PRAGMA legacy_alter_table = ON');
    tmp.db.exec('ALTER TABLE listing_title RENAME TO not_there');
    const errors: unknown[] = [];
    let result: Awaited<ReturnType<typeof runOutboxPass>> | undefined;
    const lines = await logged(async () => {
      result = await pass(15, (e) => errors.push(e));
    });
    expect(result).toMatchObject({ accepted: 0, errors: 2 });
    expect(String(errors[0])).toContain('listing_title');
    expect(errors).toHaveLength(2);
    expect(lines).toEqual([]);
    expect(bodies(phone)).toEqual([]);
  });
});

describe('a later read', () => {
  const event = (kind: 'price_drop' | 'new_listing') => {
    const key = alertEventKey({ kind, ...alert });
    return { ...record(), kind, key } as Parameters<typeof loadAlertRecords>[1];
  };
  const made = (kind: 'price_drop' | 'new_listing', min: number, labels: 'unconfirmed'[] = []) =>
    buildMessage(
      event(kind),
      loadAlertRecords(tmp.db, event(kind), 'to send'),
      labels,
      T0 + min * MIN,
    );

  it('in no known currency found a price: with none it is out of stock, or no row at all', () => {
    const none: Partial<Row> = { currency: 'unknown', effective: null, sticker: null };
    none.rawCandidates = [];
    for (const availability of ['in', 'unknown'] as const) {
      expect(() => read(12, { ...none, availability })).toThrow(
        expect.objectContaining({
          cause: expect.objectContaining({
            message: expect.stringContaining('price_observation_not_a_failed_read'),
          }),
        }),
      );
    }
    read(12, { ...none, availability: 'out' });
    expect(made('price_drop', 15).body).toBe(
      `Not found in stock at shop.example.ca when read at 2026-11-17 09:42 UTC. ${OWN}\n${LINK}`,
    );
  });

  it('leads in the message of a new listing', () => {
    read(12, { effective: 35000 });
    const { title, body } = made('new_listing', 15);
    expect(title).toBe(`New listing: ${TITLE}`);
    expect(body).toBe(
      `CA$350.00 at shop.example.ca when read at 2026-11-17 09:42 UTC. ${OWN}\n${LINK}`,
    );
  });

  it('leaves the line that says the listing is unconfirmed', () => {
    read(12, { effective: 35000 });
    expect(made('price_drop', 15, ['unconfirmed']).body.split('\n').slice(1)).toEqual([
      'Unconfirmed: this listing may not be the exact product you watch.',
      LINK,
    ]);
  });

  it('counts however long after the alert’s it was made', () => {
    read(12, { effective: 35000 });
    read(5 * 24 * 60, { effective: 44999 });
    expect(made('price_drop', 5 * 24 * 60 + 1).body).toBe(
      `CA$449.99 at shop.example.ca when read at 2026-11-22 09:30 UTC. ${OWN}\n${LINK}`,
    );
  });

  it('that does not confirm the stock leaves a price alert at the same price as it was', async () => {
    const hook = await channel('webhook');
    record();
    read(12, { availability: 'unknown' });
    await passAt(15);
    const [body] = bodies(hook);
    expect(body.text).toMatch(/^Now CA\$399\.99 at shop\.example\.ca\n/);
    expect(body.alert).not.toHaveProperty('laterRead');
  });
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
