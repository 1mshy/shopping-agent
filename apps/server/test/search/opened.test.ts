// A rejection opened for the judge, through a search (S§5.4 "Two readings", P2-M1): the pipeline
// asks the matcher to open what only the lenient reading takes for the product, the judge is sent
// it, and nothing of it is stored but what the judge answers.
import { schema } from '@agentic-dasher/db';
import { afterEach, describe, expect, it } from 'vitest';
import { specOf } from '../../src/search/model/judge.ts';
import type { JudgeListing, ModelSteps, StoredResult } from '../../src/search/types.ts';
import { CODE_ONLY_VERSIONS, cachedVerdict, verdictKeys } from '../../src/sweep/identity.ts';
import { hits, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const NAME = 'WD_BLACK SN850X 2 TB NVMe SSD';
const OPENED = 'https://shop-a.example.ca/products/sn850x';
const EXACT = 'https://shop-b.example.ca/products/sn850x';
const OTHER = 'https://shop-c.example.ca/products/sn770';
const TITLES = {
  [OPENED]: 'WD_BLACK SN850X WDS200T2X0E - SSD - 2 TB',
  [EXACT]: 'WD_BLACK SN850X 2TB',
  [OTHER]: 'WD_BLACK SN770 2TB',
};

let w: World;
afterEach(() => w.dispose());

async function search(judge?: ModelSteps['judge']) {
  w = new World();
  for (const [url, title] of Object.entries(TITLES)) {
    w.reads.set(url, [{ read: { title, sticker: 20_000, condition: 'new' } }]);
  }
  w.webAnswers.set(NAME, { outcome: { hits: hits(ENGINE, ...Object.keys(TITLES)) } });
  const service = w.build(judge === undefined ? {} : { models: { judge } });
  const started = service.start({ input: NAME, origin: 'user' });
  if (!started.ok) throw new Error('not started');
  await w.finish(started.searchRunId);
  const stored = w.run(started.searchRunId)?.result as StoredResult;
  if (stored.kind !== 'ranked') throw new Error(`not ranked: ${stored.kind}`);
  const { groups, apart } = stored.result;
  const rows = [...groups.exact, ...groups.substitute, ...groups.used, ...apart];
  const row = (url: string) => rows.find((r) => r.host === new URL(url).hostname);
  return { row, intent: w.intent(started.searchRunId), result: stored.result };
}

describe('a rejection only the lenient reading would lift', () => {
  it('is unknown in the result and stored in no verdict when there is no judge', async () => {
    const { row, result } = await search();
    expect(row(OPENED)).toMatchObject({ relation: 'unknown', decidedBy: 'rules' });
    expect(row(EXACT)).toMatchObject({ relation: 'exact', decidedBy: 'rules' });
    expect(result.headline?.listingId).toBe(row(EXACT)?.listingId);
    expect(w.db.orm.select().from(schema.matchVerdict).all()).toEqual([]);
  });

  it('is what the judge is sent, after the exact it is to confirm; what the rules reject is not', async () => {
    const sent: JudgeListing[] = [];
    const { row } = await search(async ({ listings }) => {
      sent.push(...listings);
      return listings.map((l) => ({
        listingId: l.listingId,
        relation: 'exact' as const,
        decidedBy: 'model' as const,
      }));
    });
    expect(sent.map((l) => l.title)).toEqual([TITLES[EXACT], TITLES[OPENED]]);
    expect(row(OPENED)).toMatchObject({ relation: 'exact', decidedBy: 'model' });
    expect(row(OTHER)).toMatchObject({ relation: 'other_model', decidedBy: 'rules' });
  });

  it('a model verdict on it confirms nothing for a watch, which reads code verdicts', async () => {
    const { row, intent } = await search();
    const listing = w.db.orm
      .select()
      .from(schema.listing)
      .all()
      .find((l) => l.id === row(OPENED)?.listingId);
    const store = w.db.orm
      .select()
      .from(schema.store)
      .all()
      .find((s) => s.id === listing?.storeId);
    if (listing === undefined || store === undefined) throw new Error('not stored');
    const keys = verdictKeys(listing, store);
    const specFp = specOf(intent);
    const versions = { ...CODE_ONLY_VERSIONS, promptVersion: 'search-judge-x', modelId: 'm' };
    w.db.orm
      .insert(schema.matchVerdict)
      .values({
        ...versions,
        specFp,
        listingFp: keys.primary,
        relation: 'exact',
        differingAttrs: [],
        decidedBy: 'model',
        decidedAt: new Date(w.clock.ms).toISOString(),
      })
      .run();
    expect(cachedVerdict(w.db, specFp, keys, CODE_ONLY_VERSIONS)).toBeNull();
  });
});
