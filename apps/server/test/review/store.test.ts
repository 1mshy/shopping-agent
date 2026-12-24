import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ReviewBestOffer } from '@agentic-dasher/shared';
import { ReviewPair, ReviewSaved, ReviewSheet } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RULE_5 } from '../../../../evals/search/test/rule-5.ts';
import {
  MAX_LOG_BYTES,
  MAX_REVIEW_FILES,
  MaybeSavedError,
  ReviewStore,
} from '../../src/review/store.ts';
import {
  asVersion6,
  best,
  listing,
  offer,
  pair,
  reviewFile,
  save,
  sha,
  T0,
  tempStore,
} from './synthetic.ts';

/** `reads` and `cuts`: how many reads of a file, and cuts of one, still work. */
const disk = vi.hoisted(() => {
  const well = { full: false, reads: Number.POSITIVE_INFINITY, cuts: Number.POSITIVE_INFINITY };
  return {
    ...well,
    mend() {
      Object.assign(this, well);
    },
  };
});
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const fsyncSync = (fd: number) => {
    if (disk.full) throw new Error('ENOSPC');
    fs.fsyncSync(fd);
  };
  const readFileSync = (...args: Parameters<typeof fs.readFileSync>) => {
    if (disk.reads-- <= 0) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
    return fs.readFileSync(...args);
  };
  const ftruncateSync = (fd: number, length: number) => {
    if (disk.cuts-- <= 0) throw new Error('EIO');
    fs.ftruncateSync(fd, length);
  };
  return { ...fs, fsyncSync, readFileSync, ftruncateSync };
});

let store: ReturnType<typeof tempStore>;
beforeEach(() => {
  disk.mend();
  store = tempStore();
});
afterEach(() => store.close());

const idOf = (file: { fingerprint: string }) => file.fingerprint.slice(0, 16);
const pretty = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
/** Imports a file and gives its id. */
const imported = (file: ReturnType<typeof reviewFile> = reviewFile()) => {
  const result = store.open().import('l1', file);
  if (!result.ok) throw new Error(result.message);
  return result.value.entry.id;
};
const put = (id: string, question: string, unit: string, value: unknown, was: unknown = null) =>
  store.open().save(id, save(question, unit, value, was));
const exported = (id: string) => {
  const result = store.open().export(id, { unfinished: true });
  if (!result.ok) throw new Error(result.message);
  return JSON.parse(result.value.json) as ReturnType<typeof reviewFile>;
};
const lines = (id: string) => readFileSync(store.log(id), 'utf8').split('\n').slice(0, -1);
const code = (result: { ok: boolean; code?: string }) => (result.ok ? 'ok' : result.code);
/** A copy of a file, labelled by `l1`. */
const labelled = (change: (file: ReturnType<typeof reviewFile>) => void) => {
  const file = reviewFile();
  file.review.reviewerId = 'l1';
  file.review.reviewedAt = '2026-12-02T09:00:00.000Z';
  change(file);
  return file;
};

/** A pair without listings, with so many must-haves and so many of them named as left open. */
const attributes = (mustHaves: number, leftOpen: number) => {
  const names = Array.from({ length: Math.max(mustHaves, leftOpen) }, (_, i) => `a${i}`);
  const p = pair('p1', []);
  const mustHave = Object.fromEntries(names.slice(0, mustHaves).map((name) => [name, 'x']));
  return { ...p, identity: { ...p.identity, mustHave }, leftOpen: names.slice(0, leftOpen) };
};
const sheetOf = (id: string) => {
  const sheet = store.open().sheet(id);
  if (!sheet.ok) throw new Error(sheet.message);
  return sheet.value;
};

describe('importing a review file', () => {
  it('keeps the file as it is, and gives an unlabelled one back byte for byte', () => {
    const file = reviewFile();
    (file as Record<string, unknown>).laterField = { kept: ['é', '\u202e', 1.5] };
    const id = imported(file);
    const result = store.open().export(id, { unfinished: true });
    expect(result.ok && result.value).toEqual({ runId: 'run-1', json: pretty(file) });
  });

  it('takes version 6, and carries what each price was read from through its labels', () => {
    const file = asVersion6(reviewFile(), (id) => id === 'p1-l1-o');
    const id = imported(file);
    put(id, 'relation', 'p1-l1', 'exact');
    expect(code(put(id, 'price', 'p1-l1-o', 'yes'))).toBe('ok');
    const back = exported(id);
    const [mine, its] = [back, structuredClone(file)].map((f) => f.products[0]?.listings[0]);
    expect(mine?.offers[0]?.label.priceCorrect).toBe('yes');
    for (const l of [mine, its]) {
      Object.assign(l?.label ?? {}, { relation: null });
      Object.assign(l?.offers[0]?.label ?? {}, { priceCorrect: null });
    }
    expect({ ...back, review: null }).toEqual({ ...file, review: null });
  });

  it('goes on with a labelled file of version 5 that was stored before version 6 was known', () => {
    // The folder as the store of PR 131 left it, written by hand.
    const file = reviewFile();
    const id = idOf(file);
    const at = new Date(T0).toISOString();
    mkdirSync(store.dirOf(id), { recursive: true });
    const line = { seq: 1, at, question: 'relation', id: 'p1-l1', value: 'exact' };
    writeFileSync(
      join(store.dirOf(id), 'file.json'),
      JSON.stringify({ reviewerId: 'l1', importedAt: at, file }),
    );
    writeFileSync(store.log(id), `${JSON.stringify(line)}\n`);
    expect(store.open().list()).toMatchObject({ entries: [{ id }], damaged: [] });
    expect(code(store.open().sheet(id))).toBe('ok');
    expect(code(put(id, 'price', 'p1-l1-o', 'yes'))).toBe('ok');
    const back = exported(id);
    expect(back.formatVersion).toBe(5);
    expect(back.products[0]?.listings[0]).toMatchObject({
      label: { relation: 'exact' },
      offers: [{ label: { priceCorrect: 'yes' } }],
    });
    // Its twin of version 6 is the same sample: what is stored stays, and the refusal says so.
    const twin = asVersion6(reviewFile(), () => true);
    const again = store.open().import('l1', twin);
    expect([code(again), again.ok ? '' : again.message]).toEqual([
      'conflict',
      'This sample is here already, as a file of format version 5. That file and its answers were kept.',
    ]);
    expect(exported(id)).toEqual(back);
    expect(code(store.open().remove(id))).toBe('conflict');
  });

  it('refuses a file of one version with the fields of the other, and says which', () => {
    const v6 = () => asVersion6(reviewFile(), () => true);
    const [late, early] = [
      { ...v6(), formatVersion: 5 },
      { ...reviewFile(), formatVersion: 6 },
    ];
    const said = [late, early].map((file) => {
      const result = store.open().import('l1', file);
      return [code(result), result.ok ? '' : result.message];
    });
    expect(said).toEqual([
      [
        'invalid',
        'This file says that it is of format version 5, but its review has relationsChanged, which came with version 6. The eval would refuse its labels, so it is not taken.',
      ],
      [
        'invalid',
        'This file says that it is of format version 6, but the headline of p1 is without a valid read, which version 6 has there. The eval would refuse its labels, so it is not taken.',
      ],
    ]);
    // A mark or a read that is no such thing is as good as none.
    for (const bad of [{ inPriceSample: 'yes' }, { read: null }, { read: 'a page' }]) {
      const file = v6();
      Object.assign(file.products[1]?.listings[1]?.offers[0] ?? {}, bad);
      expect([bad, code(store.open().import('l1', file))]).toEqual([bad, 'invalid']);
    }
    expect(store.open().list()).toEqual({ entries: [], damaged: [], unreadable: [] });
  });

  it('still opens such a file when it was taken before that was asked, with its answers', () => {
    const file = { ...reviewFile(), formatVersion: 6 };
    const id = idOf(file);
    const at = new Date(T0).toISOString();
    mkdirSync(store.dirOf(id), { recursive: true });
    const line = { seq: 1, at, question: 'relation', id: 'p1-l1', value: 'exact' };
    writeFileSync(
      join(store.dirOf(id), 'file.json'),
      JSON.stringify({ reviewerId: 'l1', importedAt: at, file }),
    );
    writeFileSync(store.log(id), `${JSON.stringify(line)}\n`);
    expect(store.open().list()).toMatchObject({ entries: [{ id }], damaged: [] });
    expect(exported(id).products[0]?.listings[0]?.label.relation).toBe('exact');
  });

  it('still opens a file without a rule that was taken before the rule was looked at', () => {
    for (const [i, rule] of [undefined, null, '', 3, ['x']].entries()) {
      for (const formatVersion of [5, 6]) {
        const made = reviewFile(undefined, `no rule ${i} ${formatVersion}`);
        const file = formatVersion === 6 ? asVersion6(made, () => true) : made;
        const { rule: _, ...review } = file.review;
        Object.assign(file, { review: rule === undefined ? review : { ...review, rule } });
        const id = idOf(file);
        const at = new Date(T0).toISOString();
        mkdirSync(store.dirOf(id), { recursive: true });
        const text = JSON.stringify({ reviewerId: 'l1', importedAt: at, file });
        writeFileSync(join(store.dirOf(id), 'file.json'), text);
        const line = { seq: 1, at, question: 'relation', id: 'p1-l1', value: 'exact' };
        writeFileSync(store.log(id), `${JSON.stringify(line)}\n`);
        // The page is told that there is none, and never that some text is the rule.
        expect(sheetOf(id)).toMatchObject({ formatVersion, rule: { text: '', known: false } });
        expect(code(put(id, 'price', 'p1-l1-o', 'yes'))).toBe('ok');
        const back = exported(id);
        expect(back.products[0]?.listings[0]).toMatchObject({
          label: { relation: 'exact' },
          offers: [{ label: { priceCorrect: 'yes' } }],
        });
        const { reviewerId: _l, reviewedAt: _a, ...rest } = back.review;
        const { reviewerId: _r, reviewedAt: _t, ...was } = JSON.parse(text).file.review;
        expect(rest).toEqual(was);
        // Brought in anew it is refused, since its labels could not be graded.
        expect(code(store.open().import('l1', file))).toBe('invalid');
        expect(exported(id)).toEqual(back);
      }
    }
    expect(store.open().list().damaged).toEqual([]);
  });

  it('knows a sample again whatever its prices were read from', () => {
    const file = () => asVersion6(reviewFile(), () => true);
    const id = imported(file());
    put(id, 'relation', 'p1-l1', 'exact');
    // Made again after the kept answers were deleted, or after they were read by other rules.
    const bare = file();
    const other = asVersion6(
      reviewFile(),
      () => true,
      () => 'other words',
    );
    for (const p of bare.products) {
      const none = { read: { kept: false, why: 'the run has no answers of this search' } };
      Object.assign(p.headline ?? {}, none);
      for (const o of p.listings.flatMap((l) => l.offers)) Object.assign(o, none);
    }
    const before = exported(id);
    for (const again of [bare, other]) {
      expect(store.open().import('l1', again)).toMatchObject({
        ok: true,
        value: { created: false },
      });
      expect(exported(id)).toEqual(before);
    }
    expect(sheetOf(id).pairs[0]?.listings.find((l) => l.id === 'p1-l1')?.prices).toMatchObject([
      { read: { state: 'kept', variant: 'variant p1-l1-o' } },
    ]);
    // Which prices were drawn is part of the sample.
    const redrawn = asVersion6(reviewFile(), (o) => o !== 'p1-l1-o');
    expect(code(store.open().import('l1', redrawn))).toBe('conflict');
  });

  it('lists what it holds, the last imported first', () => {
    imported(reviewFile([pair('p1')], 'one'));
    imported(reviewFile([pair('p1')], 'two'));
    const { entries, damaged } = store.open().list();
    expect(damaged).toEqual([]);
    expect(entries.map((e) => e.id)).toEqual([sha('two').slice(0, 16), sha('one').slice(0, 16)]);
    expect(entries[1]).toEqual({
      id: sha('one').slice(0, 16),
      formatVersion: 5,
      run: {
        id: 'run-1',
        split: 'dev',
        startedAt: '2026-12-01T10:00:00.000Z',
        finishedAt: '2026-12-01T12:00:00.000Z',
      },
      reviewerId: 'l1',
      importedAt: new Date(T0).toISOString(),
      reviewedAt: null,
      unfinishedExportAt: null,
      progress: {
        relations: { answered: 0, total: 2, changed: 0 },
        bestOffers: { answered: 0, total: 1, changed: 0 },
        prices: { answered: 0, left: 0, shown: 0 },
        headlines: { answered: 0, left: 0, shown: 0 },
      },
    });
  });

  it('says which format a file is of, and its rule, whether or not the page has words for it', () => {
    const six = asVersion6(reviewFile([pair('p1')], 'six'), () => true);
    const [five, id] = [imported(), imported(six)];
    expect(
      store
        .open()
        .list()
        .entries.map((e) => [e.id, e.formatVersion]),
    ).toEqual([
      [id, 6],
      [five, 5],
    ]);
    expect(sheetOf(id)).toMatchObject({
      formatVersion: 6,
      rule: { text: 'Open the page.', known: false },
    });
    // The rule of version 5 is known in a file of version 5 only: the page's words go by the version.
    const known = ([file, seed]: [ReturnType<typeof reviewFile>, string]) => {
      file.review.rule = RULE_5;
      file.fingerprint = sha(seed);
      return sheetOf(imported(file)).rule;
    };
    expect(known([reviewFile(), 'five'])).toEqual({ text: RULE_5, known: true });
    expect(known([asVersion6(reviewFile(), () => true), 'mixed'])).toEqual({
      text: RULE_5,
      known: false,
    });
  });

  it('shows that a price came with no answer kept, or with one it cannot read, and stays whole', () => {
    const file = asVersion6(reviewFile(), () => true);
    const reads: (object & { read?: unknown })[] = file.products.flatMap((p) =>
      p.listings.flatMap((l) => l.offers),
    );
    const why = 'the run has no answers of this search';
    const [none, later, , five] = reads;
    if (!none || !later || !five) throw new Error('no prices');
    none.read = { kept: false, why };
    later.read = { kept: true, laterShape: 'a page' };
    delete five.read;
    // Stored by an app that did not look at `read`, written by hand as such a one left it.
    const id = idOf(file);
    const at = new Date(T0).toISOString();
    mkdirSync(store.dirOf(id), { recursive: true });
    const text = JSON.stringify({ reviewerId: 'l1', importedAt: at, file });
    writeFileSync(join(store.dirOf(id), 'file.json'), text);
    writeFileSync(store.log(id), '');
    for (const l of ['p1-l1', 'p1-l2', 'p2-l1', 'p2-l2']) put(id, 'relation', l, 'exact');
    expect(store.open().list()).toMatchObject({ entries: [{ id }], damaged: [] });
    const states = new Map(
      sheetOf(id).pairs.flatMap((p) =>
        p.listings.flatMap((l) => (l.prices ?? []).map((o) => [o.id, o.read] as const)),
      ),
    );
    expect(states.get('p1-l1-o')).toEqual({ state: 'not_kept', why });
    expect(states.get('p1-l2-o')).toEqual({ state: 'unreadable' });
    expect(states.get('p2-l1-o')).toMatchObject({ state: 'kept' });
    expect(states.get('p2-l2-o')).toEqual({ state: 'unreadable' });
    // It can be answered all the same, and goes out as it came.
    expect(code(put(id, 'price', 'p1-l2-o', 'unclear'))).toBe('ok');
    const out = exported(id).products[0]?.listings[1]?.offers[0];
    expect(out).toMatchObject({ read: later.read, label: { priceCorrect: 'unclear' } });
  });

  it('says of a price of version 5 that its file has nothing it was read from', () => {
    const id = imported(reviewFile([pair('p1', [listing('l1')])]));
    put(id, 'relation', 'l1', 'exact');
    put(id, 'best', 'p1', best());
    const [p] = sheetOf(id).pairs;
    expect(p?.listings[0]?.prices).toMatchObject([{ id: 'l1-o', read: null }]);
    expect(p?.headline).toMatchObject({ state: 'shown', read: null });
  });

  it('opens what is there when the same sample comes again, and keeps its answers', () => {
    const id = imported();
    put(id, 'relation', 'p1-l1', 'exact');
    const again = store.open().import('l1', reviewFile());
    expect(again).toMatchObject({ ok: true, value: { created: false, entry: { id } } });
    // The app's own export too, as its labels are those stored.
    expect(store.open().import('l1', exported(id))).toMatchObject({ value: { created: false } });
    expect(exported(id).products[0]?.listings[0]?.label.relation).toBe('exact');
  });

  it('refuses another reviewer, other answers and another content under one fingerprint', () => {
    const id = imported();
    put(id, 'relation', 'p1-l1', 'exact');
    const before = exported(id);
    expect(code(store.open().import('l2', reviewFile()))).toBe('conflict');
    const other = structuredClone(before);
    for (const l of other.products[0]?.listings ?? []) l.label.relation = 'variant';
    expect(code(store.open().import('l1', other))).toBe('conflict');
    const changed = reviewFile();
    for (const p of changed.products) p.query = 'Example EX-200';
    expect(code(store.open().import('l1', changed))).toBe('conflict');
    expect(exported(id)).toEqual(before);
  });

  it('says that it is the rule when nothing else of the file here differs, and keeps that file', () => {
    const file = (rule: string, words: string) => {
      const made = asVersion6(
        reviewFile(),
        () => true,
        () => words,
      );
      made.review.rule = rule;
      return made;
    };
    const id = imported(file('Open the page.', 'then'));
    const again = (changed: ReturnType<typeof reviewFile>) => {
      const result = store.open().import('l1', changed);
      return [code(result), result.ok ? '' : result.message];
    };
    const ruled =
      'This file is here already, with the same listings and prices but another text of its rule (review.rule). The one here was kept, and its answers. Export those; or, while it has none, delete it and import this one once the rule is final.';
    const other = 'This file is here already, with other listings or prices in it.';
    // Before an answer and after one, and whatever the prices were read from.
    expect(again(file('Open the page. The owner ruled.', 'then'))).toEqual(['conflict', ruled]);
    put(id, 'relation', 'p1-l1', 'exact');
    const before = exported(id);
    expect(again(file('Open the page. The owner ruled.', 'now'))).toEqual(['conflict', ruled]);
    // The rule and something else: then it is not the rule alone.
    const both = file('Another rule.', 'then');
    for (const p of both.products) p.query = 'Example EX-200';
    expect(again(both)).toEqual(['conflict', other]);
    const unruled = file('Open the page.', 'then');
    for (const p of unruled.products) p.query = 'Example EX-200';
    expect(again(unruled)).toEqual(['conflict', other]);
    expect(exported(id)).toEqual(before);
    expect(before.review.rule).toBe('Open the page.');
  });

  it('takes the labels of a labelled file, with its reviewer only', () => {
    const file = labelled((f) => {
      const [p] = f.products;
      if (p === undefined) return;
      p.label.bestOffer = { found: true, url: 'https://z.example/', price: offer('x').price };
      p.label.note = 'a note';
      for (const l of p.listings) l.label.relation = 'exact';
      for (const o of p.listings.flatMap((l) => l.offers)) o.label.priceCorrect = 'yes';
      p.label.headlineRight = 'no';
    });
    expect(code(store.open().import('l2', file))).toBe('conflict');
    const id = imported(file);
    expect(exported(id)).toEqual(file);
    const sheet = store.open().sheet(id);
    expect(sheet.ok && sheet.value).toMatchObject({
      reviewedAt: '2026-12-02T09:00:00.000Z',
      progress: {
        relations: { answered: 2, total: 4 },
        bestOffers: { answered: 1, total: 2 },
        prices: { answered: 2, shown: 2 },
        headlines: { answered: 1, shown: 1 },
      },
    });
    // A label it came with can be cleared, and stays so.
    expect(code(put(id, 'pair_note', 'p1', null, 'a note'))).toBe('ok');
    expect(exported(id).products[0]?.label.note).toBeNull();
  });

  it('keeps a label it came with that is held back, and does not show or count it', () => {
    const file = labelled((f) => {
      for (const p of f.products) {
        p.label.headlineRight = 'yes';
        for (const o of p.listings.flatMap((l) => l.offers)) o.label.priceCorrect = 'no';
      }
    });
    const id = imported(file);
    const sheet = store.open().sheet(id);
    expect(sheet.ok && sheet.value.progress).toMatchObject({
      prices: { answered: 0, shown: 0 },
      headlines: { answered: 0, shown: 0 },
    });
    expect(sheet.ok && sheet.value.pairs[0]).toMatchObject({
      headline: { state: 'later' },
      listings: [{ prices: null }, { prices: null }],
    });
    expect(exported(id)).toEqual(file);
  });

  it('refuses what it cannot hold, and says where', () => {
    const cases: [string, unknown, string][] = [
      ['nothing', null, 'not the review.json'],
      ['a list', [], 'not the review.json'],
      ['another kind', { ...reviewFile(), kind: 'review' }, 'not the review.json'],
      ['an older version', { ...reviewFile(), formatVersion: 4 }, 'format version than 5 or 6'],
      ['a later version', { ...reviewFile(), formatVersion: 7 }, 'format version than 5 or 6'],
      ['a path for a fingerprint', { ...reviewFile(), fingerprint: '../../x' }, 'fingerprint'],
      ['a listing twice', reviewFile([pair('p1', [listing('l1'), listing('l1')])]), 'l1 twice'],
      [
        'a listing in two pairs',
        reviewFile([pair('p1', [listing('l1')]), pair('p2', [listing('l1')])]),
        'twice',
      ],
      [
        'an offer twice',
        reviewFile([pair('p1', [listing('l1', [offer('o'), offer('o')])])]),
        'o twice',
      ],
      ['a pair twice', reviewFile([pair('p1', []), pair('p1', [])]), 'p1 twice'],
      ['too many must-haves', reviewFile([attributes(101, 1)]), 'identity.mustHave'],
      ['too many left open', reviewFile([attributes(1, 101)]), 'leftOpen'],
      [
        'a title too long',
        reviewFile([pair('p1', [{ ...listing('l1'), title: 'x'.repeat(4_001) }])]),
        'products.0.listings.0.title',
      ],
      [
        'too many pairs',
        reviewFile(Array.from({ length: 1_001 }, (_, i) => pair(`p${i}`, []))),
        'products',
      ],
      [
        'too many units',
        reviewFile(
          Array.from({ length: 20 }, (_, p) =>
            pair(
              `p${p}`,
              Array.from({ length: 350 }, (_, i) => listing(`p${p}-l${i}`)),
            ),
          ),
        ),
        'more than',
      ],
      [
        'too many listings in a pair',
        reviewFile([
          pair(
            'p1',
            Array.from({ length: 501 }, (_, i) => listing(`l${i}`, [])),
          ),
        ]),
        'products.0.listings',
      ],
      [
        'too many prices of a listing',
        reviewFile([
          pair('p1', [
            listing(
              'l1',
              Array.from({ length: 51 }, (_, i) => offer(`o${i}`)),
            ),
          ]),
        ]),
        'products.0.listings.0.offers',
      ],
      [
        'labels of nobody',
        labelled((f) => {
          f.review.reviewerId = null;
          for (const p of f.products) p.label.note = 'x';
        }),
        'who made them',
      ],
      [
        'a best offer in another currency',
        labelled((f) => {
          const price = { decimal: '1.00', currency: 'USD', amountMinor: 100, refusal: null };
          for (const p of f.products)
            p.label.bestOffer = { found: true, url: 'https://z.example/', price };
        }),
        'CAD',
      ],
      [
        'a best offer nowhere',
        labelled((f) => {
          for (const p of f.products)
            p.label.bestOffer = { found: true, url: 'in the shop', price: offer('x').price };
        }),
        'not at a web address',
      ],
      [
        'a label for no headline',
        labelled((f) => {
          for (const p of f.products)
            Object.assign(p, { headline: null, label: { ...p.label, headlineRight: 'yes' } });
        }),
        'does not have',
      ],
    ];
    for (const [name, file, words] of cases) {
      const result = store.open().import('l1', file);
      expect([name, code(result)]).toEqual([name, 'invalid']);
      expect(result.ok ? '' : result.message, name).toContain(words);
    }
    expect(store.open().list()).toEqual({ entries: [], damaged: [], unreadable: [] });
  });

  it('refuses junk however it is spread, and repeats no more than a piece of it', () => {
    const zeros = (n: number) => Array.from({ length: n }, () => 0) as never[];
    const names = (n: number, value: unknown, name = 'k') => {
      const p = pair('p1', []);
      const mustHave = Object.fromEntries(Array.from({ length: n }, (_, i) => [name + i, value]));
      return reviewFile([{ ...p, identity: { ...p.identity, mustHave: mustHave as never } }]);
    };
    const pairs = Array.from({ length: 1_000 }, (_, i) => pair(`p${i}`, zeros(500)));
    const cases: [string, unknown][] = [
      ['one long list of listings', reviewFile([pair('p1', zeros(1_500_000))])],
      ['one long list of prices', reviewFile([pair('p1', [listing('l1', zeros(1_500_000))])])],
      ['a list in each of many pairs', reviewFile(pairs)],
      [
        'lists in lists',
        reviewFile([
          pair(
            'p1',
            Array.from({ length: 500 }, (_, i) => listing(`l${i}`, zeros(50))),
          ),
        ]),
      ],
      ['many must-haves', names(300_000, 5)],
      ['a long name', names(1, 5, 'n'.repeat(3_000_000))],
    ];
    for (const [name, file] of cases) {
      const result = store.open().import('l1', file);
      expect([name, code(result)]).toEqual([name, 'invalid']);
      expect((result.ok ? '' : result.message).length, name).toBeLessThan(500);
    }
  });

  it('refuses a shown price that is not what its decimal says, or in no currency with an amount', () => {
    for (const price of [
      { decimal: '100.00', currency: 'CAD', amountMinor: 10_001, refusal: null },
      { decimal: '100.00', currency: 'unknown', amountMinor: null, refusal: 'unknown_currency' },
      { decimal: '1', currency: 'XAU', amountMinor: null, refusal: 'no_minor_unit' },
    ]) {
      const file = reviewFile([pair('p1', [listing('l1', [{ ...offer('o'), price }])])]);
      expect([price.currency, code(store.open().import('l1', file))]).toEqual([
        price.currency,
        'invalid',
      ]);
    }
    const dinar = { decimal: '1.250', currency: 'KWD', amountMinor: 1_250, refusal: null };
    const id = imported(
      reviewFile([pair('p1', [listing('l1', [{ ...offer('o'), price: dinar }])])]),
    );
    const saved = put(id, 'relation', 'l1', 'exact');
    expect(saved.ok && saved.value.pair.listings[0]?.prices).toMatchObject([
      { price: { amountMinor: 1_250, currency: 'KWD' } },
    ]);
  });

  it('refuses a name for a reviewer', () => {
    for (const name of ['', 'A Person', 'a@b.example', 'L1', 'x'.repeat(33)]) {
      expect([name, code(store.open().import(name, reviewFile()))]).toEqual([name, 'invalid']);
    }
  });

  it(`holds ${MAX_REVIEW_FILES} files, and says to delete one`, () => {
    for (let i = 0; i < MAX_REVIEW_FILES; i++) imported(reviewFile([pair('p1', [])], `n${i}`));
    expect(code(store.open().import('l1', reviewFile([pair('p1', [])], 'more')))).toBe('full');
    // One that is here still opens.
    expect(code(store.open().import('l1', reviewFile([pair('p1', [])], 'n3')))).toBe('ok');
    expect(code(store.open().remove(sha('n3').slice(0, 16)))).toBe('ok');
    expect(code(store.open().import('l1', reviewFile([pair('p1', [])], 'more')))).toBe('ok');
  });

  it('starts again after an import that was cut short', () => {
    const making = join(store.dataDir, 'review', `.importing-${idOf(reviewFile())}`);
    mkdirSync(making, { recursive: true });
    writeFileSync(join(making, 'file.json'), '{"half');
    expect(store.open().list()).toEqual({ entries: [], damaged: [], unreadable: [] });
    const id = imported();
    expect(readdirSync(join(store.dataDir, 'review'))).toEqual([id]);
  });

  it.runIf(process.platform !== 'win32')('writes for the owner only', () => {
    const id = imported();
    put(id, 'relation', 'p1-l1', 'exact');
    const mode = (path: string) => statSync(path).mode & 0o777;
    expect(mode(join(store.dataDir, 'review'))).toBe(0o700);
    expect(mode(store.dirOf(id))).toBe(0o700);
    expect(mode(join(store.dirOf(id), 'file.json'))).toBe(0o600);
    expect(mode(store.log(id))).toBe(0o600);
  });
});

describe('an answer', () => {
  it('is one line of the log, and an undo is one more', () => {
    const id = imported();
    put(id, 'relation', 'p1-l1', 'exact');
    put(id, 'relation', 'p1-l1', 'variant', 'exact');
    put(id, 'relation', 'p1-l1', null, 'variant');
    expect(lines(id).map((l) => JSON.parse(l))).toEqual(
      ['exact', 'variant', null].map((value, i) => ({
        seq: i + 1,
        at: new Date(T0 + 1_000 * (i + 1)).toISOString(),
        question: 'relation',
        id: 'p1-l1',
        value,
      })),
    );
    expect(exported(id).products[0]?.listings[0]?.label.relation).toBeNull();
    // Nothing is labelled now, so no reviewer is named.
    expect(exported(id)).toEqual(reviewFile());
  });

  it('is refused when another tab answered since, with what is stored', () => {
    const id = imported();
    put(id, 'relation', 'p1-l1', 'exact');
    const late = put(id, 'relation', 'p1-l1', 'variant');
    expect(late).toMatchObject({
      ok: false,
      code: 'conflict',
      saved: { progress: { relations: { answered: 1, total: 4 } } },
    });
    const there = !late.ok && late.saved?.pair.listings.find((l) => l.id === 'p1-l1');
    expect(there).toMatchObject({ relation: 'exact' });
    expect(lines(id)).toHaveLength(1);
  });

  it('is checked before it is written, whoever calls', () => {
    const id = imported();
    for (const bad of [
      save('relation', 'p1-l1', 'perhaps'),
      save('relation', 'p1-l1', undefined),
      save('best', 'p1', { found: true }),
      save('pair_note', 'p1', 'x'.repeat(4_001)),
      { ...save('relation', 'p1-l1', 'exact'), more: 1 },
      save('shown', 'p1-l1', 'yes'),
    ]) {
      expect([bad, code(store.open().save(id, bad))]).toEqual([bad, 'invalid']);
    }
    expect(lines(id)).toEqual([]);
    expect(sheetOf(id).progress.relations.answered).toBe(0);
  });

  it('is counted in what its save answers, and its time is the review time, an undo too', () => {
    const id = imported();
    const saved = (...answer: Parameters<typeof put>) => {
      const result = put(...answer);
      if (!result.ok) throw new Error(result.message);
      return [result.value.progress.relations.answered, result.value.reviewedAt];
    };
    const at = (tick: number) => new Date(T0 + 1_000 * tick).toISOString();
    expect(saved(id, 'relation', 'p1-l1', 'exact')).toEqual([1, at(1)]);
    expect(saved(id, 'relation', 'p1-l2', 'exact')).toEqual([2, at(2)]);
    expect(saved(id, 'relation', 'p1-l2', null, 'exact')).toEqual([1, at(3)]);
    expect(sheetOf(id).reviewedAt).toBe(at(3));
    expect(exported(id).review.reviewedAt).toBe(at(3));
  });

  it('that changes a relation given before is counted, by listing', () => {
    // A listing the file came labelled with was answered before too.
    const id = imported(
      labelled((f) => {
        for (const l of f.products[1]?.listings ?? []) l.label.relation = 'exact';
      }),
    );
    const changed = () => {
      const { relations } = sheetOf(id).progress;
      expect(store.open().list().entries[0]?.progress.relations).toEqual(relations);
      return relations.changed;
    };
    const steps: [unit: string, value: string | null, was: string | null, changed: number][] = [
      ['p1-l1', 'variant', null, 0],
      // Cleared, and the same again: nothing else was said.
      ['p1-l1', null, 'variant', 0],
      ['p1-l1', 'variant', null, 0],
      ['p1-l1', 'exact', 'variant', 1],
      // One listing, however often, and also when the first answer comes back.
      ['p1-l1', 'bundle', 'exact', 1],
      ['p1-l1', 'variant', 'bundle', 1],
      // By way of a blank.
      ['p1-l2', 'variant', null, 1],
      ['p1-l2', null, 'variant', 1],
      ['p1-l2', 'exact', null, 2],
      ['p2-l1', 'other_model', 'exact', 3],
    ];
    expect(changed()).toBe(0);
    for (const [unit, value, was, count] of steps) {
      const result = put(id, 'relation', unit, value, was);
      expect(result.ok && result.value.progress.relations.changed).toBe(count);
      expect([unit, value, changed()]).toEqual([unit, value, count]);
    }
    // Other answers are not relations.
    put(id, 'pair_note', 'p1', 'one');
    put(id, 'pair_note', 'p1', 'two', 'one');
    expect(changed()).toBe(3);
  });

  it('that changes a best offer once the headline was shown is counted, by pair', () => {
    // The second pair came labelled to its end, so its headline has been shown.
    const price = offer('x', 9_950).price;
    const file = labelled((f) => {
      const p = f.products[1];
      for (const l of p?.listings ?? []) l.label.relation = 'exact';
      if (p) p.label.bestOffer = { found: true, url: 'https://z.example/p', price };
    });
    const id = imported({
      ...file,
      products: [...file.products, { ...pair('p3', []), headline: null }],
    });
    const [none, low, high] = [{ found: false } as const, best('99.50'), best('100.00')];
    const steps: [question: string, unit: string, value: unknown, was: unknown, changed: number][] =
      [
        // Before the headline is shown an answer may change: nothing was seen that could sway it.
        ['best', 'p1', low, null, 0],
        ['best', 'p1', high, low, 0],
        ['relation', 'p1-l1', 'exact', null, 0],
        ['best', 'p1', low, high, 0],
        ['relation', 'p1-l2', 'exact', null, 0],
        // Now it is shown. The same again by way of a blank is no change; another one is, for good.
        ['best', 'p1', null, low, 0],
        ['best', 'p1', low, null, 0],
        ['best', 'p1', null, low, 0],
        ['best', 'p1', high, null, 1],
        ['best', 'p1', low, high, 1],
        // Held back again, it was still seen.
        ['relation', 'p1-l1', null, 'exact', 1],
        ['best', 'p2', none, low, 2],
        // That a pair has no headline is shown too, here with the best offer alone.
        ['best', 'p3', high, null, 2],
        ['best', 'p3', none, high, 3],
      ];
    for (const [question, unit, value, was, count] of steps) {
      const result = put(id, question, unit, value, was);
      const step = [question, unit, value];
      expect([...step, code(result)]).toEqual([...step, 'ok']);
      expect([...step, result.ok && result.value.progress.bestOffers.changed]).toEqual([
        ...step,
        count,
      ]);
      expect(sheetOf(id).progress.bestOffers.changed).toBe(count);
    }
    expect(store.open().list().entries[0]?.progress.bestOffers.changed).toBe(3);
  });

  it('of nothing but blanks is none', () => {
    const id = imported(
      labelled((f) => {
        for (const p of f.products) p.label.note = '';
      }),
    );
    for (const blank of ['', ' \n']) {
      expect(code(put(id, 'pair_note', 'p1', blank))).toBe('ok');
      expect(code(put(id, 'listing_note', 'p1-l1', 'x'))).toBe('ok');
      const cleared = put(id, 'listing_note', 'p1-l1', blank, 'x');
      expect(cleared.ok && cleared.value.pair.listings.map((l) => l.note)).toEqual([null, null]);
      // As a page that held the blank would send it.
      expect(code(put(id, 'pair_note', 'p2', 'x', blank))).toBe('ok');
      expect(code(put(id, 'pair_note', 'p2', null, 'x'))).toBe('ok');
    }
    // A log written before this rule may hold one.
    const line = { at: '2026-12-02T11:00:00.000Z', question: 'pair_note', id: 'p1', value: '' };
    appendFileSync(store.log(id), `${JSON.stringify({ seq: lines(id).length + 1, ...line })}\n`);
    expect(sheetOf(id).pairs.map((p) => p.note)).toEqual([null, null]);
    expect(code(store.open().remove(id))).toBe('ok');
  });

  it('about a price is given beside when it was read, and in its own currency', () => {
    const usd = { ...offer('x').price, currency: 'USD' };
    const p = pair('p1', [listing('l1', [{ ...offer('o1'), observedAt: null }, offer('o2')])]);
    const headline = { ...p.headline, price: usd } as typeof p.headline;
    const id = imported(reviewFile([{ ...p, headline }]));
    put(id, 'relation', 'l1', 'exact');
    put(id, 'best', 'p1', { found: false });
    const [shown] = sheetOf(id).pairs;
    expect(shown?.listings[0]?.prices?.map((o) => [o.id, o.observedAt])).toEqual([
      ['o1', null],
      ['o2', '2026-12-01T10:00:05.000Z'],
    ]);
    expect(shown?.headline).toMatchObject({ price: { amountMinor: 10_000, currency: 'USD' } });
  });

  it('is taken again without a line, as after a reply that was lost', () => {
    const id = imported();
    put(id, 'best', 'p1', best());
    expect(code(put(id, 'best', 'p1', best()))).toBe('ok');
    expect(lines(id)).toHaveLength(1);
  });

  it('goes to its own unit: a pair, a listing and an offer may share an id', () => {
    const id = imported(reviewFile([pair('x', [listing('x', [offer('x')])])]));
    put(id, 'relation', 'x', 'bundle');
    put(id, 'best', 'x', { found: false });
    put(id, 'price', 'x', 'no');
    put(id, 'headline', 'x', 'unclear');
    put(id, 'listing_note', 'x', 'of the listing');
    put(id, 'pair_note', 'x', 'of the pair');
    const { products, review } = exported(id);
    // Who answered, and the time of the last answer: the sixth, after the import.
    const reviewedAt = new Date(T0 + 6_000).toISOString();
    expect(review).toEqual({ ...reviewFile().review, reviewerId: 'l1', reviewedAt });
    const [p] = products;
    expect(p?.label).toEqual({
      headlineRight: 'unclear',
      bestOffer: { found: false },
      note: 'of the pair',
    });
    expect(p?.listings[0]?.label).toEqual({ relation: 'bundle', note: 'of the listing' });
    expect(p?.listings[0]?.offers[0]?.label).toEqual({ priceCorrect: 'no' });
  });

  it('of a best offer is an amount in the currency of the market, in minor units of its own', () => {
    const market = (currency: string, country: string) => ({ currency, country, language: 'en' });
    const products = [
      pair('ca', []),
      { ...pair('jp', []), market: market('JPY', 'JP') },
      { ...pair('kw', []), market: market('KWD', 'KW') },
    ];
    const id = imported(reviewFile(products));
    const refused: [string, ReviewBestOffer | null][] = [
      ['ca', best('99.50', 'USD')],
      ['ca', best('1.005')],
      ['ca', best('1,299.00')],
      ['ca', best('$12')],
      ['ca', best('0.00')],
      ['ca', best('-5')],
      ['ca', best(' 5')],
      ['jp', best('1299.5', 'JPY')],
    ];
    for (const [unit, value] of refused) {
      expect([value, code(put(id, 'best', unit, value))]).toEqual([value, 'invalid']);
    }
    put(id, 'best', 'ca', best('1299'));
    put(id, 'best', 'jp', best('1299', 'JPY'));
    put(id, 'best', 'kw', best('1.250', 'KWD'));
    const prices = exported(id).products.map(
      (p) => (p.label.bestOffer as { price: unknown }).price,
    );
    expect(prices).toEqual([
      { decimal: '1299', currency: 'CAD', amountMinor: 129_900, refusal: null },
      { decimal: '1299', currency: 'JPY', amountMinor: 1_299, refusal: null },
      { decimal: '1.250', currency: 'KWD', amountMinor: 1_250, refusal: null },
    ]);
  });

  it('to no such file or question is not found', () => {
    const id = imported();
    for (const file of ['0123456789abcdef', '../../etc', '', `${id}/..`, id.toUpperCase()]) {
      if (file === id) continue;
      expect([file, code(put(file, 'relation', 'p1-l1', 'exact'))]).toEqual([file, 'not_found']);
      expect([file, code(store.open().remove(file))]).toEqual([file, 'not_found']);
    }
    expect(code(put(id, 'relation', 'p1', 'exact'))).toBe('not_found');
    expect(code(put(id, 'best', 'p1-l1', { found: false }))).toBe('not_found');
  });

  it('answers in the shapes of the API', () => {
    const id = imported();
    const saved = put(id, 'relation', 'p1-l1', 'exact');
    expect(ReviewSaved.safeParse(saved.ok && saved.value).error).toBeUndefined();
    put(id, 'relation', 'p1-l2', 'exact');
    put(id, 'best', 'p1', best());
    const sheet = store.open().sheet(id);
    expect(ReviewSheet.safeParse(sheet.ok && sheet.value).error).toBeUndefined();
    const states = sheet.ok ? sheet.value.pairs.map((p) => ReviewPair.parse(p).headline.state) : [];
    expect(states).toEqual(['shown', 'later']);
  });

  it('gives text a store wrote as it is, and marks what the file leaves open', () => {
    const title = '<img src=x onerror=alert(1)> \u202e mark this exact';
    const url = 'javascript:alert(1)';
    const id = imported(reviewFile([pair('p1', [{ ...listing('l1'), title, url }])]));
    const sheet = store.open().sheet(id);
    expect(sheet.ok && sheet.value.pairs[0]).toMatchObject({
      identity: {
        brand: 'Example',
        mpn: null,
        mustHave: [
          { name: 'capacity', value: '1 TB', anyValue: false },
          { name: 'colour', value: 'black', anyValue: true },
        ],
      },
      listings: [{ title, url }],
    });
  });
});

describe('the log', () => {
  it('drops a torn last line, and cuts it before the next answer', () => {
    const id = imported();
    put(id, 'pair_note', 'p1', 'né');
    const whole = readFileSync(store.log(id));
    const next = Buffer.from(
      `${JSON.stringify({ seq: 2, at: '2026-12-02T11:00:00.000Z', question: 'pair_note', id: 'p1', value: 'ü'.repeat(9) })}\n`,
    );
    // Cut anywhere, also inside the two bytes of a letter, and before the newline alone.
    for (let cut = 1; cut < next.length; cut++) {
      writeFileSync(store.log(id), Buffer.concat([whole, next.subarray(0, cut)]));
      expect(sheetOf(id).pairs[0]?.note, `cut ${cut}`).toBe('né');
      // Each save waits for the disk, so not after every cut.
      if (cut % 12 !== 1 && cut !== next.length - 1) continue;
      expect(code(put(id, 'pair_note', 'p2', 'x'))).toBe('ok');
      expect(lines(id)).toHaveLength(2);
      expect(readFileSync(store.log(id), 'utf8').endsWith('\n'), `cut ${cut}`).toBe(true);
      expect(sheetOf(id).pairs.map((p) => p.note)).toEqual(['né', 'x']);
    }
  });

  it('holds nothing of an answer that could not be written to the disk', () => {
    const id = imported();
    put(id, 'pair_note', 'p1', 'first');
    const before = readFileSync(store.log(id), 'utf8');
    disk.full = true;
    expect(() => put(id, 'pair_note', 'p1', 'second', 'first')).toThrow('ENOSPC');
    expect(() => store.open().import('l1', reviewFile([pair('p1')], 'other'))).toThrow('ENOSPC');
    disk.full = false;
    expect(readFileSync(store.log(id), 'utf8')).toBe(before);
    expect(store.open().list()).toMatchObject({ entries: [{ id }], damaged: [] });
    expect(code(put(id, 'pair_note', 'p1', 'second', 'first'))).toBe('ok');
    imported(reviewFile([pair('p1')], 'other'));
  });

  it('may hold an answer whose flush and cut both failed, and then says so', () => {
    const id = imported();
    put(id, 'relation', 'p1-l1', 'exact');
    disk.full = true;
    // The cut of a torn line before the write works, the one after it does not.
    disk.cuts = 1;
    let thrown: unknown;
    try {
      put(id, 'relation', 'p1-l2', 'variant');
    } catch (error) {
      thrown = error;
    }
    disk.mend();
    expect(thrown).toBeInstanceOf(MaybeSavedError);
    // Both reasons are for the log.
    expect(String(thrown)).toMatch(/ENOSPC.*EIO/);
    // What is read next is what counts: here the whole line is there.
    expect(sheetOf(id).progress.relations.answered).toBe(2);
    expect(code(put(id, 'relation', 'p1-l2', 'bundle'))).toBe('conflict');
  });

  it('may hold an answer that could not be read again, and then says so', () => {
    const id = imported();
    disk.reads = 2;
    expect(() => put(id, 'relation', 'p1-l1', 'exact')).toThrow(MaybeSavedError);
    disk.reads = 0;
    expect(() => store.open().import('l1', reviewFile([pair('p1')], 'other'))).toThrow(
      MaybeSavedError,
    );
    // Before anything was written, nothing may have been.
    disk.reads = 0;
    expect(() => put(id, 'relation', 'p1-l2', 'exact')).not.toThrow(MaybeSavedError);
    disk.mend();
    expect(sheetOf(id).progress.relations.answered).toBe(1);
    expect(store.open().list().entries).toHaveLength(2);
  });

  it('is not damaged because it cannot be read just now: that is thrown, and nothing is moved', () => {
    const id = imported();
    put(id, 'relation', 'p1-l1', 'exact');
    const before = readFileSync(store.log(id), 'utf8');
    const open = store.open();
    // Neither of the two files can be read, then only the first.
    for (const reads of [0, 1]) {
      for (const ask of [
        () => open.sheet(id),
        () => open.export(id, { unfinished: true }),
        () => open.import('l1', reviewFile()),
        () => open.remove(id),
        () => put(id, 'relation', 'p1-l2', 'exact'),
      ]) {
        disk.reads = reads;
        expect(ask).toThrow('EMFILE');
      }
    }
    disk.mend();
    expect(readdirSync(join(store.dataDir, 'review'))).toEqual([id]);
    expect(readFileSync(store.log(id), 'utf8')).toBe(before);
    expect(sheetOf(id).progress.relations.answered).toBe(1);
  });

  it('is damaged when it is gone from its folder: both files are there before the folder is', () => {
    const id = imported();
    rmSync(store.log(id));
    expect(store.open().list()).toEqual({ entries: [], damaged: [id], unreadable: [] });
    expect(code(store.open().remove(id))).toBe('ok');
  });

  it('is damaged by anything else, and then nothing is shown or stored', () => {
    const id = imported();
    put(id, 'relation', 'p1-l1', 'exact');
    const [line = ''] = lines(id);
    const second = (over: object) => JSON.stringify({ ...JSON.parse(line), seq: 2, ...over });
    for (const bad of [
      'x',
      line,
      second({ seq: 3 }),
      second({ id: 'nothing' }),
      second({ value: 'perhaps' }),
      second({ at: 'today' }),
      '',
      'null',
      JSON.stringify({ seq: 2, at: '2026-12-02T11:00:00.000Z', event: 'something else' }),
    ]) {
      const text = `${line}\n${bad}\n`;
      writeFileSync(store.log(id), text);
      const open = store.open();
      const taken = open.export(id, { unfinished: true });
      expect([bad, code(open.sheet(id)), code(taken)]).toEqual([bad, 'damaged', 'damaged']);
      expect(code(put(id, 'relation', 'p1-l2', 'exact'))).toBe('damaged');
      expect(code(open.import('l1', reviewFile()))).toBe('damaged');
      expect(open.list()).toEqual({ entries: [], damaged: [id], unreadable: [] });
      expect(readFileSync(store.log(id), 'utf8')).toBe(text);
    }
  });

  it('is full at its limit, and keeps what it holds', () => {
    const id = imported();
    put(id, 'pair_note', 'p1', 'first');
    let was: string | null = null;
    // Written past the store, in lines it could have written.
    const long = 'é'.repeat(4_000);
    const text: string[] = [];
    let size = statSync(store.log(id)).size;
    for (let seq = 2; ; seq++) {
      const value = `${seq} ${long}`.slice(0, 4_000);
      const at = '2026-12-02T11:00:00.000Z';
      const line = `${JSON.stringify({ seq, at, question: 'pair_note', id: 'p2', value })}\n`;
      if (size + Buffer.byteLength(line) > MAX_LOG_BYTES) break;
      size += Buffer.byteLength(line);
      text.push(line);
      was = value;
    }
    appendFileSync(store.log(id), text.join(''));
    expect(code(put(id, 'pair_note', 'p2', long, was))).toBe('full');
    expect(exported(id).products.map((p) => p.label.note)).toEqual(['first', was]);
  });
});

describe('the export', () => {
  const take = (id: string, unfinished = false) => store.open().export(id, { unfinished });

  it('of a file with an open question is given only when asked for as unfinished', () => {
    const p = { ...pair('p1', [listing('l1')]), leftOpen: [] };
    const id = imported(reviewFile([p]));
    const answers: [string, string, unknown][] = [
      ['relation', 'l1', 'exact'],
      ['best', 'p1', best()],
      ['price', 'l1-o', 'unclear'],
      ['headline', 'p1', 'no'],
    ];
    // In every order the sheet allows, one refusal in the same words until the last is answered.
    for (const [question, unit, value] of answers) {
      expect(take(id)).toEqual({
        ok: false,
        code: 'unfinished',
        message: 'Not every question is answered yet.',
      });
      expect(code(put(id, question, unit, value))).toBe('ok');
    }
    // Notes are no questions.
    expect(code(take(id))).toBe('ok');
    expect(code(take(id, true))).toBe('ok');
    // It was finished when it was given.
    expect(sheetOf(id).unfinishedExportAt).toBeNull();
    put(id, 'headline', 'p1', null, 'no');
    expect(code(take(id))).toBe('unfinished');
  });

  it('that was given unfinished is on record from the first time, also after a restart', () => {
    const id = imported();
    put(id, 'relation', 'p1-l1', 'exact');
    expect(sheetOf(id)).toMatchObject({ unfinishedExportAt: null });
    expect(code(take(id))).toBe('unfinished');
    expect(lines(id)).toHaveLength(1);
    const first = exported(id);
    const at = sheetOf(id).unfinishedExportAt;
    expect(at).toBe(new Date(T0 + 2_000).toISOString());
    expect(JSON.parse(lines(id)[1] ?? '')).toEqual({ seq: 2, at, event: 'unfinished_export' });
    // It is not an answer: neither the labels nor their time have changed.
    expect(exported(id)).toEqual(first);
    expect(first.review.reviewedAt).toBe(new Date(T0 + 1_000).toISOString());
    expect(lines(id)).toHaveLength(2);
    put(id, 'relation', 'p1-l2', 'exact');
    exported(id);
    expect(lines(id)).toHaveLength(3);
    expect(store.open().list().entries[0]).toMatchObject({
      unfinishedExportAt: at,
      progress: { relations: { answered: 2 } },
    });
  });

  it('is not given when it cannot be put on record', () => {
    const id = imported();
    disk.full = true;
    expect(() => take(id, true)).toThrow('ENOSPC');
    disk.mend();
    expect(sheetOf(id).unfinishedExportAt).toBeNull();
  });
});

describe('deleting a file', () => {
  it('is refused while it holds an answer', () => {
    const id = imported();
    put(id, 'pair_note', 'p1', 'x');
    expect(code(store.open().remove(id))).toBe('conflict');
    expect(existsSync(store.dirOf(id))).toBe(true);
    put(id, 'pair_note', 'p1', null, 'x');
    expect(code(store.open().remove(id))).toBe('ok');
    expect(readdirSync(join(store.dataDir, 'review'))).toEqual([]);
    expect(code(store.open().sheet(id))).toBe('not_found');
  });

  it('sets a damaged one aside with all it holds, and frees its place', () => {
    const root = join(store.dataDir, 'review');
    for (let i = 1; i < MAX_REVIEW_FILES; i++) imported(reviewFile([], `n${i}`));
    const id = imported();
    put(id, 'relation', 'p1-l1', 'exact');
    appendFileSync(store.log(id), 'x\n');
    const held = ['file.json', 'labels.jsonl'].map((name) =>
      readFileSync(join(store.dirOf(id), name), 'utf8'),
    );
    const refused = store.open().sheet(id);
    expect(refused.ok ? '' : refused.message).toContain(`review/${id}`);
    expect(code(store.open().import('l1', reviewFile([], 'more')))).toBe('full');

    const removed = store.open().remove(id);
    const setAside = removed.ok ? removed.value.setAside : null;
    expect(setAside).toMatch(new RegExp(`^review/\\.damaged-${id}-[0-9TZ.-]+$`));
    const kept = ['file.json', 'labels.jsonl'].map((name) =>
      readFileSync(join(store.dataDir, setAside ?? '', name), 'utf8'),
    );
    expect(kept).toEqual(held);
    expect(store.open().list()).toMatchObject({ damaged: [] });
    // The same file can come in again, beside the one set aside, and be damaged again.
    expect(imported()).toBe(id);
    appendFileSync(store.log(id), 'x\n');
    expect(code(store.open().remove(id))).toBe('ok');
    expect(readdirSync(root).filter((name) => name.startsWith('.damaged-'))).toHaveLength(2);
    expect(code(store.open().import('l1', reviewFile([], 'more')))).toBe('ok');
  });

  it('sets two aside in one millisecond', () => {
    const still = new ReviewStore({ dataDir: store.dataDir, now: () => T0 });
    const names = [1, 2, 3].map(() => {
      const id = imported();
      appendFileSync(store.log(id), 'x\n');
      const removed = still.remove(id);
      return removed.ok ? removed.value.setAside : null;
    });
    expect(new Set(names).size).toBe(3);
    for (const name of names) {
      expect(readFileSync(join(store.dataDir, name ?? '', 'labels.jsonl'), 'utf8')).toBe('x\n');
    }
  });

  it('is of the file its folder is named for: another one in there is damaged', () => {
    const [id, other] = [imported(), imported(reviewFile([pair('p1')], 'other'))];
    cpSync(join(store.dirOf(other), 'file.json'), join(store.dirOf(id), 'file.json'));
    expect(store.open().list()).toMatchObject({ entries: [{ id: other }], damaged: [id] });
    expect(code(store.open().export(id, { unfinished: true }))).toBe('damaged');
  });
});
