// The matcher scorer on synthetic rows and records (never the real gold set).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { GoldProduct, ListingSnapshot, RelationLabel } from '../lib/formats.ts';
import {
  plannerShaped,
  plannerShapedRefusal,
  reportsFor,
  withCategoryWords,
} from '../lib/planner-shaped.ts';
import {
  askedFor,
  formatOpened,
  formatScore,
  goldRelations,
  listingFor,
  type ScoredRow,
  scoreRows,
} from '../lib/score-matcher.ts';

const row = (gold: ScoredRow['gold'], predicted: ScoredRow['predicted'], i = 0): ScoredRow => ({
  snapshotId: `example-s${i}`,
  gold,
  predicted,
});

describe('scoreRows', () => {
  const rows = [
    row('exact', 'exact', 1),
    row('exact', 'exact', 2),
    row('variant', 'exact', 3),
    row('exact', 'unknown', 4),
    row('other_model', 'other_model', 5),
    row('accessory_or_part', 'unknown', 6),
  ];
  const s = scoreRows(rows);

  it('identity precision: of the listings called exact, the share gold-labelled exact', () => {
    expect(s).toMatchObject({ predictedExact: 3, truePositives: 2, precision: 2 / 3 });
  });

  it('recall: of the gold exact listings, the share called exact', () => {
    expect(s).toMatchObject({ goldExact: 3, recall: 2 / 3 });
  });

  it('counts the listings left unknown and fills the confusion table by relation', () => {
    expect(s.unknown).toBe(2);
    expect(s.n).toBe(6);
    expect(s.confusion.exact.exact).toBe(2);
    expect(s.confusion.variant.exact).toBe(1);
    expect(s.confusion.exact.unknown).toBe(1);
    expect(s.confusion.accessory_or_part.unknown).toBe(1);
    expect(s.confusion.bundle.bundle).toBe(0);
  });

  it('reports no ratio when its denominator is zero', () => {
    const none = scoreRows([row('variant', 'unknown')]);
    expect(none.precision).toBeNull();
    expect(none.recall).toBeNull();
  });

  it('prints every figure with the count it rests on', () => {
    const text = formatScore(s, 'example');
    expect(text).toContain('snapshots scored: n = 6');
    expect(text).toContain('66.7% = 2 / 3 called exact');
    expect(text).toContain('66.7% = 2 / 3 gold exact');
    expect(text).toContain('left unknown: 2 of 6');
  });
});

describe('gold relations', () => {
  const label = (
    snapshotId: string,
    relation: RelationLabel['relation'],
    pass: RelationLabel['pass'],
  ) =>
    ({ snapshotId, relation, pass, labellerId: 'l1', labelledAt: '2026-11-02T10:00:00Z' }) as const;

  it('an adjudicated label replaces the primary one; a second label never counts', () => {
    const gold = goldRelations([
      label('example-s1', 'exact', 'primary'),
      label('example-s1', 'unknown', 'adjudicated'),
      label('example-s2', 'variant', 'primary'),
      label('example-s2', 'bundle', 'second'),
    ]);
    expect(gold.get('example-s1')).toBe('unknown');
    expect(gold.get('example-s2')).toBe('variant');
  });
});

describe('the gold records in the matcher shape', () => {
  const product: GoldProduct = {
    id: 'example-p001',
    category: 'example-category',
    country: 'CA',
    identity: {
      brand: 'Example Brand',
      model: 'EX-100',
      mpn: 'EX100-BLK',
      gtin: '4006381333931',
      mustHave: { chargingCase: 'USB-C', colour: 'black' },
      condition: 'new',
      packQuantity: 1,
    },
  };

  it('asks for brand and model as the name, with the identifiers and must-haves', () => {
    expect(askedFor(product)).toEqual({
      name: 'Example Brand EX-100',
      brand: 'Example Brand',
      model: 'EX-100',
      mpn: 'EX100-BLK',
      gtin: '04006381333931',
      mustHave: [
        { attribute: 'charging_case', value: 'USB-C' },
        { attribute: 'colour', value: 'black' },
      ],
      packQuantity: 1,
    });
  });

  it('does not repeat a brand the model already starts with', () => {
    const p = { ...product, identity: { ...product.identity, model: 'Example Brand EX-100' } };
    expect(askedFor(p).name).toBe('Example Brand EX-100');
  });

  it('hands the matcher the listing fields and the capture URL, never the price context', () => {
    const snapshot: ListingSnapshot = {
      id: 'example-p001-s01',
      productId: 'example-p001',
      capture: {
        url: 'https://shop.example/p/ex-100',
        country: 'CA',
        capturedAt: '2026-11-01T15:04:05Z',
      },
      listing: {
        title: 'Example Brand EX-100, black',
        brand: 'Example Brand',
        gtin: '2001234567893',
        variantAttributes: { colour: 'black' },
        condition: 'new',
        sellerKind: 'first_party',
        storeHost: 'shop.example',
      },
      context: { priceText: '$199.99', currency: 'CAD' },
    };
    expect(listingFor(snapshot)).toEqual({
      title: 'Example Brand EX-100, black',
      brand: 'Example Brand',
      mpn: null,
      gtin: '2001234567893',
      variant: { colour: 'black' },
      url: 'https://shop.example/p/ex-100',
    });
  });
});

describe('the asked side as the planner writes it', () => {
  const asked = {
    name: 'Example Brand EX-100',
    brand: 'Example Brand',
    model: 'EX-100',
    mpn: 'EX100-BLK',
    gtin: '04006381333931',
    mustHave: [{ attribute: 'colour', value: 'black' }],
    packQuantity: 1,
  };
  const words = { 'example-p001': 'Desk Lamp' };

  it('drops the MPN and the GTIN and nothing else', () => {
    expect(plannerShaped(asked)).toEqual({ ...asked, mpn: null, gtin: null });
  });

  it('puts the category words behind the name, once', () => {
    const once = withCategoryWords(asked, 'example-p001', words);
    expect(once).toEqual({ ...asked, name: 'Example Brand EX-100 Desk Lamp' });
    expect(withCategoryWords(once, 'example-p001', words)).toEqual(once);
  });

  it('says so when a product has no category words, rather than scoring it without', () => {
    expect(() => withCategoryWords(asked, 'example-p002', words)).toThrow('example-p002');
  });

  it('scores the gold identity as a watch asks, then the others without identifiers', () => {
    const [gold, planner, category, ...more] = reportsFor({
      plannerShaped: false,
      categoryWords: true,
    });
    expect(more).toEqual([]);
    expect(gold?.ask(asked, 'mx-master-3s')).toEqual(asked);
    expect(gold?.options).toEqual({});
    for (const r of [planner, category]) {
      expect(r?.ask(asked, 'mx-master-3s')).toMatchObject({ mpn: null, gtin: null });
      expect(r?.options).toEqual({ openRejections: true });
    }
    expect(planner?.ask(asked, 'mx-master-3s').name).toBe(asked.name);
    expect(category?.ask(asked, 'mx-master-3s').name).toBe(`${asked.name} Wireless Mouse`);
  });

  it('prints one report without a flag and two with the first', () => {
    expect(reportsFor({ plannerShaped: false, categoryWords: false })).toHaveLength(1);
    expect(reportsFor({ plannerShaped: true, categoryWords: false })).toHaveLength(2);
  });

  it('counts the rejections opened for the judge by gold label', () => {
    const opened = { ...row('exact', 'unknown', 1), rule: 'lenient_only' };
    const rows = [
      opened,
      { ...opened, gold: 'variant' as const },
      { ...opened, rule: 'unconfirmed' },
    ];
    expect(formatOpened(rows)).toBe(
      'rejections opened for the judge: 2 of 3, by gold label: exact 1, variant 1',
    );
    expect(formatOpened([])).toContain('0 of 0, by gold label: none');
  });

  it('runs on the dev side only', () => {
    expect(plannerShapedRefusal('dev')).toBeNull();
    expect(plannerShapedRefusal('held_out')).toContain('dev split only');
  });

  it.each(['--planner-shaped', '--category-words'])(
    'the command refuses %s on held-out',
    (flag) => {
      const cli = fileURLToPath(new URL('../score-matcher.ts', import.meta.url));
      // A set that does not exist: the refusal comes before any file is opened.
      const run = spawnSync(process.execPath, [cli, 'no-such-set', 'held_out', flag], {
        encoding: 'utf8',
      });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain('dev split only');
      expect(run.stdout).toBe('');
    },
  );
});
