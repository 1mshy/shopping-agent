import { Readable } from 'node:stream';
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { importTranco } from '../../src/ops/import-tranco.ts';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { CA, Clock, insertStore, TempDb } from '../sweep/harness.ts';

let tmp: TempDb;
beforeEach(() => {
  tmp = new TempDb();
});
afterEach(() => tmp.dispose());

function intake() {
  const clock = new Clock();
  const deps = { db: tmp.db, now: clock.now, market: () => CA };
  const app = createWatchRoutes({
    ...deps,
    watches: createWatchService(deps),
    refresh: () => ({ runId: 1, joined: false }),
  });
  return (host: string, product: string) =>
    app.request('/watches', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: `https://${host}/products/${product}` }),
    });
}
it('persists caution and the specific known host on pasted storefront intake, preserving subsequent owner decisions', async () => {
  const save = intake();
  insertStore(tmp.db, { host: 'northshop.ca', trustTier: 'known' });
  expect((await save('n0rthshop.ca', 'one')).status).toBe(201);
  const s = schema.store;
  const stored = () => tmp.db.orm.select().from(s).where(eq(s.host, 'n0rthshop.ca')).get();
  expect(stored()).toMatchObject({
    trustTier: 'caution',
    trustReasons: ['Hostname resembles known storefront northshop.ca'],
    source: 'pasted',
    isShop: 'unknown',
  });
  for (const trustTier of ['known', 'blocked', 'caution', 'unverified'] as const) {
    tmp.db.orm
      .update(s)
      .set({ trustTier, trustReasons: ['owner decision'] })
      .where(eq(s.host, 'n0rthshop.ca'))
      .run();
    expect((await save('n0rthshop.ca', trustTier)).status).toBe(201);
    expect(stored()).toMatchObject({ trustTier, trustReasons: ['owner decision'] });
  }
});

it('requires a locally known reference, leaves ordinary differences and other suffixes unverified', async () => {
  const save = intake();
  insertStore(tmp.db, { host: 'northshop.ca', trustTier: 'caution' });
  insertStore(tmp.db, { host: 'northshop.org', trustTier: 'known' });
  for (const host of ['n0rthshop.ca', 'northshopp.org', 'northshop.example']) {
    expect((await save(host, 'item')).status).toBe(201);
    expect(
      tmp.db.orm.select().from(schema.store).where(eq(schema.store.host, host)).get(),
    ).toMatchObject({ trustTier: 'unverified', trustReasons: [] });
  }
});

it.each(['www.n0rthshop.ca', 'www.n0rthshop.ca.'])(
  'recognises an exact known alias %s before assigning a look-alike signal',
  async (host) => {
    const save = intake();
    insertStore(tmp.db, { host, trustTier: 'known' });
    insertStore(tmp.db, { host: 'northshop.ca', trustTier: 'known' });
    expect((await save('n0rthshop.ca', 'item')).status).toBe(201);
    expect(
      tmp.db.orm.select().from(schema.store).where(eq(schema.store.host, 'n0rthshop.ca')).get(),
    ).toMatchObject({ trustTier: 'unverified', trustReasons: [] });
  },
);

it("adds the registrable domain's Tranco rank as a reason at intake and leaves the tier alone", async () => {
  await importTranco(
    Readable.from(['1,amazon.ca\r\n2,myshopify.com\r\n3,n0rthshop.ca\r\n4,amazon.co.uk\r\n']),
    tmp.file,
    { listId: 'PY22J', listDate: '2026-11-26' },
    { now: () => Date.parse('2026-11-29T00:00:00.000Z') },
  );
  const save = intake();
  insertStore(tmp.db, { host: 'northshop.ca', trustTier: 'known' });
  const stored = (host: string) =>
    tmp.db.orm.select().from(schema.store).where(eq(schema.store.host, host)).get();
  for (const [host, tier, reasons] of [
    [
      'www.amazon.ca',
      'unverified',
      ['amazon.ca is in the Tranco top 1M (rank 1, list PY22J of 2026-11-26)'],
    ],
    [
      'smile.amazon.co.uk.',
      'unverified',
      ['amazon.co.uk is in the Tranco top 1M (rank 4, list PY22J of 2026-11-26)'],
    ],
    // The platform's rank says nothing about one storefront on its shared suffix.
    ['kettles.myshopify.com', 'unverified', []],
    ['unranked.ca', 'unverified', []],
    // A rank never lifts a look-alike's caution.
    [
      'n0rthshop.ca',
      'caution',
      [
        'Hostname resembles known storefront northshop.ca',
        'n0rthshop.ca is in the Tranco top 1M (rank 3, list PY22J of 2026-11-26)',
      ],
    ],
  ] as const) {
    expect((await save(host, 'item')).status, host).toBe(201);
    expect(stored(host), host).toMatchObject({ trustTier: tier, trustReasons: reasons });
  }
});

it('retains the spelling of a fully qualified known host in its reason', async () => {
  const save = intake();
  insertStore(tmp.db, { host: 'www.northshop.ca.', trustTier: 'known' });
  expect((await save('n0rthshop.ca', 'item')).status).toBe(201);
  expect(
    tmp.db.orm.select().from(schema.store).where(eq(schema.store.host, 'n0rthshop.ca')).get(),
  ).toMatchObject({
    trustTier: 'caution',
    trustReasons: ['Hostname resembles known storefront www.northshop.ca.'],
  });
});
