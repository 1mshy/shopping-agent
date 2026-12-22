// Fix round 1 of P2-6a2, finding 2: a read that makes no observation writes nothing. `saveRead`
// decides first (what exists, the record, the default-variant rule) and inserts only then, so a
// refused read leaves `store`, `listing` and `price_observation` as they were; for a Catalog lead,
// whose URL a row would otherwise hold, as for any other.
import { schema } from '@agentic-dasher/db';
import type { ListingRead } from '@agentic-dasher/sources';
import { afterEach, describe, expect, it } from 'vitest';
import { hits, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const WEB = 'https://web-shop.example.ca/products/crew-sock';
const LEAD = 'https://lead-shop.example.ca/products/secret-catalog-handle?_gsid=Kq7';
const LEAD_READ = 'https://lead-shop.example.ca/products/secret-catalog-handle';

/** A default variant on a listing's first read with no variant to pin: `variant_not_found`. */
const NO_PIN: Partial<ListingRead> = {
  title: null,
  sticker: 2_500,
  variants: { byDefault: true, chosen: null, seen: [] } as unknown as ListingRead['variants'],
};
/** A negative claimed price: the observation record refuses it (`not_a_record`). */
const NOT_A_RECORD: Partial<ListingRead> = { title: null, sticker: 2_500, referenceClaimed: -5 };

describe('a refused read writes nothing (S§2.10, S§5.3)', () => {
  let w: World;
  afterEach(() => w.dispose());

  const counts = () => ({
    store: w.db.orm.select().from(schema.store).all().length,
    listing: w.db.orm.select().from(schema.listing).all().length,
    observation: w.db.orm.select().from(schema.priceObservation).all().length,
  });

  for (const [name, read] of [
    ['variant_not_found', NO_PIN],
    ['not_a_record', NOT_A_RECORD],
  ] as const) {
    it(`${name}: a web hit's read leaves every table as it was`, async () => {
      w = new World();
      w.webAnswers.set('crew sock', { outcome: { hits: hits(ENGINE, WEB) } });
      w.reads.set(WEB, [{ read }]);
      const before = counts();
      const svc = w.build();
      const started = svc.start({ input: 'crew sock', origin: 'user' });
      if (!started.ok) throw new Error('not started');
      await w.finish(started.searchRunId);
      expect(w.readCalls).toEqual([WEB]);
      expect(counts()).toEqual(before);
      expect(w.run(started.searchRunId)?.status).toBe('completed');
    });

    it(`${name}: a Catalog-only lead's read leaves every table as it was`, async () => {
      w = new World();
      w.catalogLeads([{ url: LEAD }]);
      w.reads.set(LEAD_READ, [{ read }]);
      const before = counts();
      const svc = w.build({ catalog: w.catalog(), webSearch: null });
      const started = svc.start({ input: 'crew sock', origin: 'user' });
      if (!started.ok) throw new Error('not started');
      await w.finish(started.searchRunId);
      expect(w.readCalls).toEqual([LEAD_READ]);
      expect(counts()).toEqual(before);
      const stored = `${w.rawEvents(started.searchRunId)}${JSON.stringify(w.run(started.searchRunId))}`;
      expect(stored).not.toContain('secret-catalog-handle');
    });
  }
});
