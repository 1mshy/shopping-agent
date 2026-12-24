// The properties of the two readings (packages/core/test/matching/readings.ts) over real text: the
// gold set's dev rows, as each scorer report asks for them, every matcher case of the corpus, and
// the titles two live searches read. Dev split only: the held-out rows are never read here.
import { fileURLToPath } from 'node:url';
import type { MatchInput } from '@agentic-dasher/core';
import { describe, expect, it } from 'vitest';
import { checkReadings } from '../../../packages/core/test/matching/readings.ts';
import { area as wrongVariant } from '../../corpus/areas/known-failure-wrong-variant/area.ts';
import { area as identifiers } from '../../corpus/areas/match-identifiers/area.ts';
import { area as ownerRulings } from '../../corpus/areas/match-owner-rulings/area.ts';
import { area as searchNames } from '../../corpus/areas/match-search-names/area.ts';
import { DRIVE_TITLES, drive } from '../../corpus/areas/match-search-names/cases/search-names.ts';
import { area as titleRules } from '../../corpus/areas/match-title-rules/area.ts';
import { reportsFor } from '../lib/planner-shaped.ts';
import { askedFor, listingFor } from '../lib/score-matcher.ts';
import { loadSide } from '../lib/side.ts';

const DEV = loadSide(fileURLToPath(new URL('../sets/matcher-v1', import.meta.url)), 'dev');

/**
 * The work: every reading of 2,601 rows (867 a report), or of the corpus and the live titles, by both
 * matchers. A second or so on a quiet machine; 64 s was seen at a load of 335.
 */
const LIMIT = { timeout: 240_000 };

function broken(inputs: readonly MatchInput[]): string[] {
  return inputs.flatMap((input) => {
    const c = checkReadings(input);
    return c.broken.map((p) => `${p}: ${input.asked.name} | ${input.listing.title}`);
  });
}

describe('the readings over the dev rows', () => {
  const reports = reportsFor({ plannerShaped: true, categoryWords: true });
  const inputs = reports.map(({ ask }) =>
    DEV.rows.map(({ product, snapshot, gold }) => ({
      id: snapshot.id,
      gold,
      input: { asked: ask(askedFor(product), product.id), listing: listingFor(snapshot) },
    })),
  );

  it('reads the dev side and only it', () => {
    expect(DEV.products).toHaveLength(41);
    expect(DEV.rows).toHaveLength(867);
    expect(DEV.unlabelled).toBe(0);
  });

  it('hold for every row of every report', LIMIT, () => {
    expect(broken(inputs.flat().map((r) => r.input))).toEqual([]);
  });

  it('open only rows whose gold label is exact', LIMIT, () => {
    const opened = inputs.map((rows) => rows.filter((r) => checkReadings(r.input).opened));
    expect(opened.map((rows) => rows.length)).toEqual([0, 4, 5]);
    expect(new Set(opened.flat().map((r) => r.gold))).toEqual(new Set(['exact']));
  });

  it.each(['sonicare-4100-s13', 'sonicare-4100-s19'])('%s stays another line', (id) => {
    for (const rows of inputs) {
      const row = rows.find((r) => r.id === id);
      expect(row?.gold).toBe('other_line');
      expect(row && checkReadings(row.input).search.relation).toBe('other_line');
    }
  });
});

describe('the readings over the corpus and the live titles', () => {
  it('hold for every matcher case, and move no answer of the ported areas', LIMIT, () => {
    const ported = [titleRules, identifiers, ownerRulings, wrongVariant].flatMap((a) => a.cases);
    expect(ported).toHaveLength(158);
    expect(broken([...ported, ...searchNames.cases].map((c) => c.input))).toEqual([]);
    for (const c of ported) {
      const { main, plain, search } = checkReadings(c.input);
      expect([plain.relation, search.relation], c.id).toEqual([main.relation, main.relation]);
    }
  });

  it('hold for every live title under every name and brand field', LIMIT, () => {
    const inputs = Object.values(DRIVE_TITLES).flatMap((title) =>
      ['', ' NVMe SSD', ' SSD', ' M.2 NVMe SSD'].flatMap((words) =>
        [null, 'WD', 'WD_BLACK', 'Western Digital', 'SanDisk'].map((brand) => ({
          asked: drive(`WD_BLACK SN850X 2 TB${words}`),
          listing: { title, brand, mpn: null, gtin: null, variant: {}, url: null },
        })),
      ),
    );
    expect(inputs).toHaveLength(380);
    expect(broken(inputs)).toEqual([]);
    expect(inputs.filter((i) => checkReadings(i).opened).length).toBeGreaterThan(0);
  });
});
