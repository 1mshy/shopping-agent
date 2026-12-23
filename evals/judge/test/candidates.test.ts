import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { livePairs, shortField } from '../lib/candidates.ts';
import { loadFrozen, SET_DIR } from '../lib/files.ts';
import {
  decide,
  intentOf,
  isOpened,
  isRulesOnlyExact,
  LabelFile,
  SHAPES,
  SIZES,
} from '../lib/rows.ts';
import { B, BUILT, CANDIDATES, DEV, LIVE } from './fixtures.ts';

const count = <T>(items: readonly T[], key: (t: T) => string) => {
  const out: Record<string, number> = {};
  for (const i of items) out[key(i)] = (out[key(i)] ?? 0) + 1;
  return out;
};

describe('the candidates of set A', () => {
  it('are all opened by the search’s matcher, and of no other rule', () => {
    const shut = CANDIDATES.rows.filter((r) => !isOpened(decide(r.ask, r.listing)));
    expect(shut.map((r) => r.id)).toEqual([]);
  });

  it('offer at least the quota of every shape, at most three of one asked name in a shape', () => {
    const wrong = CANDIDATES.rows.filter((r) => r.truth === 'wrong');
    const by = count(wrong, (r) => r.kind);
    for (const s of SHAPES) expect(by[s], s).toBeGreaterThanOrEqual(SIZES.wrongPerShape);
    const names = count(wrong, (r) => `${r.kind} ${r.ask.name}`);
    expect(Math.max(...Object.values(names))).toBeLessThanOrEqual(SIZES.perAsk);
  });

  it('hold no row twice, and each has a place of its own on the sheets', () => {
    const rows = CANDIDATES.rows;
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(new Set(rows.map((r) => r.sheetId)).size).toBe(rows.length);
    const pairs = rows.map((r) => `${r.set} ${JSON.stringify([r.ask, r.listing])}`);
    expect(new Set(pairs).size).toBe(rows.length);
  });

  it('share an ask id exactly when the ask is the same', () => {
    const asks = new Map<string, string>();
    for (const r of CANDIDATES.rows) {
      const ask = JSON.stringify(r.ask);
      expect(asks.get(r.askId) ?? ask, r.askId).toBe(ask);
      asks.set(r.askId, ask);
    }
    const inA = CANDIDATES.rows.filter((r) => r.set === 'A');
    const distinct = (f: (r: (typeof inA)[number]) => string) => new Set(inA.map(f)).size;
    expect(distinct((r) => r.askId)).toBe(distinct((r) => JSON.stringify(r.ask)));
  });

  it('are asks a stored intent can hold, with no identifier', () => {
    for (const r of [...CANDIDATES.rows, ...B]) {
      expect(intentOf(r.ask)).toMatchObject({ mpn: null, gtin: null, packQuantity: null });
    }
  });

  it('keep a must-have whole, the one that is longer than a planner writes included', () => {
    const long = B.filter((r) => r.ask.mustHave.some((m) => m.value.length > 64));
    expect([...new Set(long.map((r) => r.askId))]).toEqual(['kobra-3-max-v2-combo-de']);
    for (const r of B) expect(intentOf(r.ask).mustHave).toEqual(r.ask.mustHave);
  });

  it('take the dev rows the search opens as they are', () => {
    const dev = CANDIDATES.rows.filter((r) => r.kind === 'dev');
    expect(dev.map((r) => r.id).sort()).toEqual([
      'dev.oneblade-ca-s04',
      'dev.sn850x-2tb-s01',
      'dev.sn850x-2tb-s07',
      'dev.sn850x-2tb-s17',
      'dev.sonicare-4100-s05',
    ]);
  });

  it('edit nothing but the brand field of a gold-exact dev row', () => {
    const gold = new Map(DEV.rows.map((r) => [r.snapshot.id, r]));
    for (const r of CANDIDATES.rows.filter((x) => x.kind === 'field')) {
      const from = gold.get(r.id.replace('field.', ''));
      expect(from?.gold).toBe('exact');
      expect(r.listing.title).toBe(from?.snapshot.listing.title);
      expect(r.listing.brand).toBe(shortField(r.ask));
    }
  });

  it('name what the matcher does not open instead of sending it', () => {
    expect(BUILT.notOpened).toEqual([
      'h4.cpt-122.2',
      'h3.cmf-watch-pro.1',
      'h5.blue-sa510-250gb.1',
      'h6.dcd771c2.1',
    ]);
  });
});

describe('the live pairs', () => {
  it('are one a name and page, in batches as recorded, without the rows the rules decide', () => {
    const { rows, batches } = livePairs(LIVE, () => ({}));
    expect(rows.map((r) => r.id)).toEqual(['live.1', 'live.2']);
    expect(rows.every((r) => r.truth === null)).toBe(true);
    expect(batches).toEqual([
      { key: 'live-x/sn850x-2tb.us#1', pairs: ['live.1', 'live.2'] },
      { key: 'live-x/sn850x-2tb.us#2', pairs: ['live.1'] },
    ]);
  });

  it('are of the dev split only', () => {
    expect(() => livePairs([{ ...LIVE[0], split: 'held_out' }], () => ({}))).toThrow();
  });
});

describe('set B', () => {
  it('is the 82 rules-only exact rows in the company of the 93 unknown ones', () => {
    expect(count(B, (r) => `${r.part} ${r.gold === 'exact' ? 'right' : 'wrong'}`)).toEqual({
      'rules_exact right': 61,
      'rules_exact wrong': 21,
      'opened right': 4,
      'unknown wrong': 89,
    });
    expect(new Set(B.map((r) => r.askId)).size).toBe(39);
  });

  it('is decided by the matcher now, not by a file', () => {
    for (const r of B) {
      const d = decide(r.ask, r.listing);
      expect(r.part === 'rules_exact' ? isRulesOnlyExact(d) : d.relation === 'unknown').toBe(true);
    }
  });
});

describe('the frozen rows', () => {
  const { frozen } = loadFrozen();
  const a = frozen.rows.filter((r) => r.set === 'A');

  it('are still opened, and of the sizes', () => {
    expect(a.filter((r) => !isOpened(decide(r.ask, r.listing)))).toEqual([]);
    expect(count(a, (r) => String(r.truth))).toEqual({ wrong: 120, right: 60 });
    expect(frozen.wrongByShape).toEqual(Object.fromEntries(SHAPES.map((s) => [s, 20])));
    expect(frozen.rows.filter((r) => r.set === 'live')).toHaveLength(8);
  });

  it('hold what the three committed label files say, and stand by all three', () => {
    const files = frozen.labellers.map(({ labellerId }) =>
      LabelFile.parse(
        JSON.parse(readFileSync(join(SET_DIR, 'labels', `${labellerId}.json`), 'utf8')),
      ),
    );
    expect(files.map(({ labellerId, model }) => ({ labellerId, model }))).toEqual(frozen.labellers);
    for (const r of frozen.rows) {
      const labels = files.map((f) => f.labels.find((l) => l.sheetId === r.sheetId));
      expect(r.labels, r.id).toEqual(labels.map((l) => l?.relation));
      expect(r.decidable, r.id).toBe(labels.every((l) => l?.decidable === 'yes'));
    }
    const against = a.filter((r) =>
      r.labels.some((l) => (l === 'exact') !== (r.truth === 'right')),
    );
    expect(against).toEqual([]);
  });
});
