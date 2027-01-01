import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REVIEW_IMPORT_LIMIT_BYTES } from '../../../apps/server/src/app.ts';
import {
  appendEntry,
  changedSetup,
  checkSetup,
  importBytes,
  MANIFEST_VERSION,
  type Manifest,
  markHeldOut,
  QUEUE_LIMIT_BYTES,
  readEntries,
  readHeldOut,
  readManifest,
  readReview,
  resumeEntries,
  writeManifest,
  writeReport,
} from '../lib/files.ts';
import { heldOutProblem } from '../lib/options.ts';
import { PAGE_KEY_VERSION } from '../lib/page.ts';
import { KeptPages, pagesFile, writePages } from '../lib/pages.ts';
import { runFromRows, storeReads, toEntry } from '../lib/record.ts';
import { REVIEW_VERSION } from '../lib/review.ts';
import { appendChecked, holdsKey, KeyLeak, keyFrom, writeChecked } from '../lib/secret.ts';
import { loadSearchSet } from '../lib/set.ts';
import { pageOf } from './shops.ts';
import { at, modelRun, record, row } from './synthetic.ts';

const KEY = 'sk-fake-0123456789-abcdefgh?>?>';
const set = loadSearchSet();
const query = set.queries.find((q) => q.id === 'a1-mini.ca');
if (query === undefined) throw new Error('no query');
const trial = (n: number, over: Record<string, unknown> = {}) => ({
  ...record({ query: 'a1-mini', trial: n, rows: [row(1, 'a.example', 100)], over }),
  runId: 'r1',
});
const manifest = (over: Partial<Manifest> = {}): Manifest => ({
  formatVersion: MANIFEST_VERSION,
  runId: 'r1',
  createdAt: '2026-12-01T10:00:00.000Z',
  commit: 'abc',
  setSha256: 'x',
  split: 'dev',
  products: ['a1-mini'],
  markets: ['CA'],
  trials: 3,
  model: 'claude-haiku-5-5',
  matcherVersion: 'm',
  webSearch: true,
  engineWait: true,
  paceMs: [5_000],
  keepQueryCache: false,
  cancelAfterMs: null,
  allowDirty: false,
  allowUnknownCost: false,
  ...over,
});

const OLD_MANIFEST =
  '{"formatVersion":4,"runId":"r1","createdAt":"2026-12-01T10:00:00.000Z","commit":"abc","setSha256":"x","split":"dev","products":["a1-mini"],"markets":["CA"],"trials":3,"model":null,"matcherVersion":"m","webSearch":true,"engineWait":true,"paceMs":[5000],"keepQueryCache":false,"cancelAfterMs":null,"allowDirty":false,"allowUnknownCost":false}';

let dir = '';
const path = (name: string) => join(dir, name);
const text = (name: string) => readFileSync(path(name), 'utf8');
const write = (name: string, value: unknown) => writeFileSync(path(name), JSON.stringify(value));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'search-eval-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the report', () => {
  /** Labels everything in a review file, as a reviewer would, and gives what was written. */
  const label = (name: string, over: Record<string, unknown> = {}) => {
    const file = readReview(path(name));
    file.review = { ...file.review, reviewerId: 'l1', reviewedAt: '2026-12-02T10:00:00.000Z' };
    for (const l of file.products.flatMap((p) => p.listings)) {
      l.label = { relation: 'exact', note: null };
      for (const o of l.offers) o.label.priceCorrect = 'yes';
    }
    write(name, { ...file, ...over });
    return file;
  };
  const report = (over: Partial<Manifest>, trials = 3) => {
    write('manifest.json', manifest(over));
    for (let i = 1; i <= trials; i++) appendEntry(dir, trial(i), null);
    return writeReport(dir).text;
  };
  it('prints every option that selects or alters the searches at its top', () => {
    const top = report({
      keepQueryCache: true,
      webSearch: false,
      cancelAfterMs: 700,
      allowDirty: true,
      allowUnknownCost: true,
      paceMs: [1_234, 99],
    }).split('Counts')[0];
    for (const words of [
      '--split dev',
      '--products a1-mini',
      '--markets CA',
      '--trials 3',
      '--model claude-haiku-5-5',
      '--no-web-search',
      '--keep-query-cache',
      '--cancel-after-ms 700',
      '--pace-ms 1234, 99',
      '--allow-dirty',
      '--allow-unknown-cost',
    ]) {
      expect(top).toContain(words);
    }
  });
  it('says rules only, and gives the reason in place of a figure', () => {
    const all = report({ model: null, keepQueryCache: true });
    expect(all).toContain('--rules-only');
    expect(all).toContain(
      'repeat_headline_agreement: not measured (the query cache was kept between trials',
    );
  });
  it('says when searches of the selection are missing, and how a median is taken', () => {
    expect(report({}, 2)).toContain('INCOMPLETE: 2 of the 3 selected searches are recorded');
    expect(text('report.txt')).toContain('the mean of the middle two');
  });
  it('refuses labels made before the run went on, and keeps them', () => {
    report({}, 1);
    const file = label('review.json');
    expect(writeReport(dir).text).toContain('identity_precision: 1 plain share');
    appendEntry(dir, trial(2), null);
    appendEntry(dir, trial(3), null);
    const after = writeReport(dir);
    expect(after.refused).toBe(true);
    expect(after.text).toContain('identity_precision: not measured (');
    expect(after.text).toContain('an earlier state of the run');
    expect(readReview(path('review.json'))).toEqual(file);
    expect(readReview(path('review-current.json')).fingerprint).not.toBe(file.fingerprint);
  });
  it('leaves a file to label however often the run went on, and names it', () => {
    report({}, 1);
    const kept = [label('review.json')];
    for (const [i, name] of ['review-current.json', 'review-current-2.json'].entries()) {
      appendEntry(dir, trial(i + 2), null);
      const after = writeReport(dir);
      expect(after.refused).toBe(true);
      expect(after.text).toContain(`The current sample is in ${path(name)}: label it`);
      expect(after.text).toContain(`--labels ${path(name)}`);
      kept.push(label(name));
      const forgotten = writeReport(dir).text;
      expect(forgotten).toContain(`is in ${path(name)}, which already holds labels`);
      expect(forgotten).toContain(`--labels ${path(name)}`);
      expect(forgotten).not.toContain(': label it');
      const labelled = writeReport(dir, { labels: path(name) });
      expect(labelled.refused).toBe(false);
      expect(labelled.text).not.toContain('--labels ');
      expect(labelled.text).toContain('identity_precision: 1 plain share');
    }
    const names = ['review.json', 'review-current.json', 'review-current-2.json'];
    expect(names.map((n) => readReview(path(n)))).toEqual(kept);
    expect(existsSync(path('review-current-3.json'))).toBe(false);
  });
  it('withholds only the label gates for a review file that cannot be used', () => {
    report({}, 1);
    const file = label('review.json');
    const kept = (name: string, value: unknown, words: string, labels?: string) => {
      write(name, value);
      const after = writeReport(dir, labels === undefined ? {} : { labels });
      expect(after.refused).toBe(true);
      expect(after.text).toContain('wall_p50: 10000 ms');
      expect(after.text).toContain('identity_precision: not measured (');
      expect(after.text).toContain(words);
      expect(after.text).not.toContain('"code"');
      expect(JSON.parse(text(name))).toEqual(JSON.parse(JSON.stringify(value)));
    };
    const other = path('other.json');
    kept('other.json', { ...file, id: 'r2' }, 'is of run r2, not r1', other);
    const nobody = { ...file, review: { ...file.review, reviewerId: null } };
    kept('review.json', nobody, 'a labelled file says who reviewed it');
    kept('review.json', { ...file, formatVersion: 3 }, 'is of format version 3, not 6');
    // The version before the page key and the state changed.
    kept('review.json', { ...file, formatVersion: 4 }, 'is of format version 4, not 6');
    expect(writeReport(dir).text).toContain(`is in ${path('review-current.json')}: label it`);
    kept('review.json', 7, 'review.json');
    writeFileSync(path('review.json'), '{');
    expect(writeReport(dir).text).toContain('cannot be read as JSON');
    expect(text('review.json')).toBe('{');
    label('review-current.json');
    expect(writeReport(dir).text).toContain(
      `is in ${path('review-current.json')}, which already holds labels`,
    );
  });
  it('lists every review file of the run with what it gives, and says which it graded', () => {
    write('manifest.json', manifest({ trials: 1 }));
    const rows = Array.from({ length: 9 }, (_, i) => row(i + 1, `s${i}.example`, 100));
    appendEntry(dir, { ...record({ query: 'a1-mini', rows }), runId: 'r1' }, null);
    writeReport(dir, { samples: { identity: 4, price: 5 } });
    label('review.json');
    writeReport(dir, { samples: { identity: 'all', price: 2 } });
    label('review-current.json');
    write('mine.json', readReview(path('review.json')));
    write('broken.json', { kind: 'search_review' });
    const listed = (labels?: string) => {
      const all = writeReport(dir, labels === undefined ? {} : { labels }).text;
      return (all.split('Review files of the run')[1] ?? '').split(/\n {2}(?=\S)/).slice(1);
    };
    const own = listed();
    expect(own).toHaveLength(4);
    expect(own.map((l) => l.trim().split(/[ :]/)[0]?.split('\n')[0])).toEqual([
      'broken.json',
      'mine.json',
      'review-current.json',
      'review.json',
    ]);
    expect(own[0]).toContain('cannot be used');
    expect(own[2]).toContain('identity all, price 2; 11 labels');
    expect(own[2]).toContain('identity_precision 1 plain share (n = 9)');
    expect(own[3]).toContain('(the one graded above)');
    expect(own[3]).toContain('identity 4, price 5; 9 labels');
    expect(own[3]).toMatch(
      /identity_precision estimate 1, lower limit 0\.\d+ \(\d of 9\) \(n = 4\)/,
    );
    expect(own.filter((l) => l.includes('graded above'))).toHaveLength(1);
    const other = listed(path('review-current.json'));
    expect(other[2]).toContain('(the one graded above)');
    expect(other[3]).not.toContain('graded above');
    const { reviewFiles } = JSON.parse(text('report.json'));
    expect(reviewFiles.map((f: { labels: number }) => f.labels)).toEqual([null, 9, 11, 9]);
    // One kept outside the folder is listed when it is the one graded.
    const outside = mkdtempSync(join(tmpdir(), 'search-eval-test-'));
    writeFileSync(join(outside, 'away.json'), text('review.json'));
    const away = listed(join(outside, 'away.json'));
    expect(away).toHaveLength(5);
    expect(away.join('\n')).toContain(`${join(outside, 'away.json')} (the one graded above)`);
    rmSync(outside, { recursive: true });
  });
  it('lists a file it cannot use with its sizes, its label count and the reason', () => {
    write('manifest.json', manifest({ trials: 1 }));
    const rows = Array.from({ length: 9 }, (_, i) => row(i + 1, `s${i}.example`, 100));
    appendEntry(dir, { ...record({ query: 'a1-mini', rows }), runId: 'r1' }, null);
    writeReport(dir, { samples: { identity: 4, price: 5 } });
    const file = label('review.json');
    const { samples: _, ...unsized } = file;
    write('blanked.json', { ...file, review: { ...file.review, reviewerId: null } });
    write('old.json', { ...file, formatVersion: 3 });
    write('other.json', { ...file, id: 'r2' });
    write('sizes.json', { samples: { identity: 'all', price: 7 } });
    write('unsized.json', unsized);
    write('odd.json', { samples: 5, products: [null, { listings: 3 }, { listings: [{}] }] });
    writeFileSync(path('cut.json'), '{');
    const all = writeReport(dir, { labels: path('blanked.json') });
    expect(all.refused).toBe(true);
    const lines = all.text.split('\n');
    const line = (name: string) => {
      const i = lines.findIndex((l) => l.startsWith(`  ${name}`));
      return [lines[i]?.trim(), lines[i + 1]?.trim()];
    };
    const held = 'identity 4, price 5; 9 labels';
    expect(line('blanked.json')).toEqual([
      `blanked.json (the one to be graded): ${held}`,
      'cannot be used: the review file is not valid: review: a labelled file says who reviewed it (an opaque handle) and when',
    ]);
    expect(line('old.json')).toEqual([
      `old.json: format 3; ${held}`,
      expect.stringContaining('cannot be used: the review file is of format version 3'),
    ]);
    expect(line('other.json')).toEqual([
      `other.json: ${held}`,
      'cannot be used: the review file is of run r2, not r1',
    ]);
    expect(line('sizes.json')[0]).toBe('sizes.json: identity all, price 7');
    expect(line('unsized.json')[0]).toBe('unsized.json: sizes not readable; 9 labels');
    expect(line('odd.json')[0]).toBe('odd.json: sizes not readable; 0 labels');
    expect(line('cut.json')).toEqual([
      'cut.json',
      'cannot be used: the review file cannot be read as JSON',
    ]);
    expect(all.text).toContain(
      `${path('blanked.json')} could not be graded: the review file is not valid`,
    );
  });
  it('says in the list why a gate is not measured', () => {
    write('manifest.json', manifest({ trials: 1 }));
    appendEntry(dir, trial(1), null);
    const [, list] = writeReport(dir).text.split('Review files of the run');
    expect(list).toContain('identity_precision not measured (0 of 1 labelled)');
  });
  it('says that a labelled file named on the command line does not exist', () => {
    const missing = path('nowhere.json');
    report({}, 1);
    const after = writeReport(dir, { labels: missing });
    expect(after.refused).toBe(true);
    expect(after.text).toContain(`${missing} could not be graded: the review file does not exist`);
    expect(after.text).not.toContain('cannot be read as JSON');
    expect(existsSync(missing)).toBe(false);
  });
  it('names the grader that made it: its page key, its label format and its commit', () => {
    const versions = `page key ${PAGE_KEY_VERSION}, review file format ${REVIEW_VERSION}`;
    expect(report({}, 1)).toContain(`graded with ${versions}, commit unknown`);
    expect(writeReport(dir, { commit: 'abc-dirty' }).text).toContain(
      `graded with ${versions}, commit abc-dirty`,
    );
    expect(JSON.parse(text('report.json')).grader).toEqual({
      pageKeyVersion: PAGE_KEY_VERSION,
      reviewVersion: REVIEW_VERSION,
      commit: 'abc-dirty',
    });
  });
  it('grades a run made before listings were keyed by page, under the new keys', () => {
    // As written by the runner of PR 90: manifest version 4, record version 2, review version 3.
    write('manifest.json', JSON.parse(OLD_MANIFEST));
    for (const n of [1, 2, 3]) {
      const urls = { 1: `https://www.a.example/products/x?srsltid=t${n}` };
      const old = record({ query: 'a1-mini', trial: n, rows: [row(1, 'a.example', 100)], urls });
      writeFileSync(
        path('searches.jsonl'),
        `${JSON.stringify({ ...old, runId: 'r1', formatVersion: 2 })}\n`,
        { flag: 'a' },
      );
    }
    const old = { formatVersion: 3, kind: 'search_review', id: 'r1' };
    write('review.json', old);
    const first = writeReport(dir);
    expect(first.refused).toBe(true);
    expect(first.text).toContain('wall_p50: 10000 ms');
    expect(first.text).toContain('is of format version 3, not 6');
    expect(first.text).toContain(`The current sample is in ${path('review-current.json')}`);
    expect(JSON.parse(text('review.json'))).toEqual(old);
    label('review-current.json');
    const graded = writeReport(dir, { labels: path('review-current.json') });
    expect(graded.refused).toBe(false);
    expect(graded.text).toContain('identity_precision: 1 plain share (n = 1 ');
    expect(graded.text).toContain('price_correctness: 1 plain share (n = 1 ');
  });
  it('grades a labelled file by the sizes it was drawn with, and draws anew on request', () => {
    write('manifest.json', manifest({ trials: 1 }));
    const rows = Array.from({ length: 9 }, (_, i) => row(i + 1, `s${i}.example`, 100));
    appendEntry(dir, { ...record({ query: 'a1-mini', rows }), runId: 'r1' }, null);
    const sizes = { identity: 4, price: 5 };
    writeReport(dir, { samples: sizes });
    expect(readReview(path('review.json')).samples).toEqual(sizes);
    // An unlabelled file keeps its sizes when nothing else is asked for.
    writeReport(dir);
    expect(readReview(path('review.json')).samples).toEqual(sizes);
    label('review.json');
    expect(writeReport(dir).text).toContain('(n = 4 labelled of 9 listings');
    const more = writeReport(dir, { samples: { identity: 'all' } });
    expect(more.refused).toBe(false);
    expect(more.text).toContain('(n = 4 labelled of 9 listings');
    expect(more.text).toContain(
      `The current sample is in ${path('review-current.json')}: label it`,
    );
    expect(readReview(path('review-current.json')).samples).toEqual({ identity: 'all', price: 5 });
    label('review-current.json');
    const all = writeReport(dir, { labels: path('review-current.json') }).text;
    expect(all).toContain('identity_precision: 1 plain share (n = 9');
  });
  it('prints what the review queue counted beside the gates, and grades nothing by it', () => {
    const blank = report({}, 1);
    const none = { relationsChanged: null, bestOffersChanged: null, relationsAfterExport: null };
    expect(JSON.parse(text('review.json')).review).toMatchObject(none);
    expect(blank).not.toContain('review queue counted');
    const file = label('review.json');
    const plain = writeReport(dir).text;
    const line = (review: Record<string, unknown>) => {
      write('review.json', { ...file, review: { ...file.review, ...review } });
      const lines = writeReport(dir).text.split('\n');
      const at = lines.findIndex((l) => l.includes('review queue counted'));
      const [said] = at < 0 ? [''] : lines.splice(at, 1);
      expect(lines.join('\n')).toBe(plain);
      return said?.trim();
    };
    expect(line({ relationsChanged: 3, bestOffersChanged: 0, relationsAfterExport: 2 })).toBe(
      'the review queue counted (no gate): 3 listings given another relation after their first, 0 pairs given another best offer after their headline was shown, 2 listings first given a relation after an unfinished export',
    );
    expect(line({ relationsChanged: 0, bestOffersChanged: 1 })).toBe(
      'the review queue counted (no gate): 0 listings given another relation after their first, 1 pairs given another best offer after their headline was shown',
    );
    // One labelled by hand holds none, and may not name them.
    expect(line({})).toBe('');
    expect(line(Object.fromEntries(Object.keys(none).map((name) => [name, undefined])))).toBe('');
    for (const bad of [-1, 1.5, '3']) {
      write('review.json', { ...file, review: { ...file.review, relationsChanged: bad } });
      expect(writeReport(dir).text).toContain('is not valid: review.relationsChanged');
    }
  });
  it('says when it could not look for the key', () => {
    const words = 'not checked for the model key';
    expect(report({}, 1)).toContain(words);
    expect(writeReport(dir, { key: KEY }).text).not.toContain(words);
  });
});

describe('what the stores answered, in the review file', () => {
  const HOST = 'a.example';
  /** Trial `n`'s kept answers: its page at this price, another shop's, and one that came later. */
  const keep = (n: number, price: string, over: Record<string, unknown> = {}) => {
    const answer = (url: string, ms: number, text: string) => ({
      ...{ url, finalUrl: url, status: 200, contentType: 'text/html', at: at(ms) },
      ...{ cartCurrency: null, bytes: text.length, text, omitted: null },
    });
    const read = {
      ...{ listingId: 1, observationId: 1, url: `https://${HOST}/p/1`, reproduced: true },
      ...{ from: [1], variant: '2TB', identifiers: null, currency: 'CAD', figures: [price] },
      place: null,
    };
    const pages = KeptPages.parse({
      ...{ formatVersion: 1, kind: 'search_pages', runId: 'r1', key: `a1-mini.ca#${n}` },
      answers: [
        answer('https://b.example/p/1', 1_000, pageOf('77.00')),
        answer(`https://${HOST}/p/1`, 2_000, pageOf(price)),
        answer(`https://www.${HOST}/p/2`, 3_000, pageOf('88.00')),
        answer(`https://${HOST}/p/1`, 9_000, pageOf('99.00')),
      ],
      reads: [{ ...read, ...over }],
    });
    writePages(dir, pages, null);
  };
  const run = (...prices: number[]) => {
    write('manifest.json', manifest({ trials: prices.length }));
    prices.forEach((price, i) => {
      const rows = [row(1, HOST, price)];
      appendEntry(dir, { ...record({ query: 'a1-mini', trial: i + 1, rows }), runId: 'r1' }, null);
    });
    return writeReport(dir);
  };
  const product = () => {
    const found = readReview(path('review.json')).products[0];
    if (found === undefined) throw new Error('no product');
    return found;
  };
  const offers = () => product().listings.flatMap((l) => l.offers);

  it('stand beside each price and the headline, with where they lie whole', () => {
    keep(1, '149.50');
    run(14_950);
    const read = offers()[0]?.read;
    expect(product().headline?.read).toEqual(read);
    if (!read?.kept) throw new Error('not kept');
    expect(read).toMatchObject({
      file: pagesFile('a1-mini.ca#1'),
      reproduced: true,
      variant: '2TB',
      answers: [{ place: 1, url: `https://${HOST}/p/1`, status: 200, at: at(2_000) }],
      inVisibleText: true,
    });
    const said = read.excerpts.map((e) => e.text).join('\n');
    expect(said).toContain('"price":"149.50"');
    expect(said).toContain('Our price C$149.50');
    for (const other of ['77.00', '88.00', '99.00']) expect(said).not.toContain(other);
  });
  it('are of its own page for a headline, whichever row of the search it is', () => {
    const shown = [
      { id: 1, host: 'b.example', price: '77.25' },
      { id: 2, host: HOST, price: '149.50' },
      { id: 3, host: 'c.example', price: '88.75' },
    ];
    const pages = KeptPages.parse({
      ...{ formatVersion: 1, kind: 'search_pages', runId: 'r1', key: 'a1-mini.ca#1' },
      answers: shown.map(({ id, host, price }) => ({
        ...{ url: `https://${host}/p/${id}`, finalUrl: `https://${host}/p/${id}`, status: 200 },
        ...{ contentType: 'text/html', at: at(2_000), cartCurrency: null, omitted: null },
        ...{ bytes: 1, text: pageOf(price) },
      })),
      reads: shown.map(({ id, host, price }, i) => ({
        ...{ listingId: id, observationId: id, url: `https://${host}/p/${id}`, reproduced: true },
        ...{ from: [i], variant: null, identifiers: null, currency: 'CAD', figures: [price] },
        place: null,
      })),
    });
    const rows = shown.map(({ id, host, price }) => row(id, host, Number(price) * 100));
    for (const { id, host, price } of shown) {
      rmSync(path('searches.jsonl'), { force: true });
      write('manifest.json', manifest({ trials: 1 }));
      writePages(dir, pages, null);
      appendEntry(dir, { ...record({ query: 'a1-mini', rows, headline: id }), runId: 'r1' }, null);
      writeReport(dir);
      const { headline, listings } = product();
      expect(headline).toMatchObject({ store: host, price: { decimal: price } });
      if (!headline?.read.kept) throw new Error('not kept');
      expect(headline.read.answers.map((a) => a.url)).toEqual([`https://${host}/p/${id}`]);
      const said = headline.read.excerpts.map((e) => e.text).join('\n');
      expect(said).toContain(`"price":"${price}"`);
      for (const other of shown.filter((o) => o.id !== id)) expect(said).not.toContain(other.price);
      expect(headline.read).toEqual(listings.find((l) => l.store === host)?.offers[0]?.read);
    }
  });
  it('name the address that answered without what it added for a visitor, and reach to the id of what was priced', () => {
    const listing = `https://${HOST}/p/1`;
    const text = `{"variants":[{"id":440001,"title":"Red","note":"${'x'.repeat(900)}","price":"149.50"}]}`;
    const from = text.indexOf('149.50');
    const answer = {
      ...{ url: listing, finalUrl: `https://www.${HOST}/en/p/1?sid=url-session-42`, status: 200 },
      ...{ contentType: 'application/json', at: at(2_000), cartCurrency: 'CAD' },
      ...{ bytes: text.length, text, omitted: null },
    };
    const named = { brand: 'Acme', gtin: null, mpn: null, sku: null, externalId: '440001' };
    const read = {
      ...{ listingId: 1, observationId: 1, url: listing, reproduced: true, from: [0] },
      ...{ variant: 'Red', identifiers: named, currency: 'CAD', figures: ['149.50'] },
      place: { answer: 0, from, to: from + 6 },
    };
    const search = { runId: 'r1', key: 'a1-mini.ca#1', answers: [answer], reads: [read] };
    const kept = { formatVersion: 1, kind: 'search_pages', ...search };
    writePages(dir, KeptPages.parse(kept), null);
    run(14_950);
    const got = offers()[0]?.read;
    if (!got?.kept) throw new Error('not kept');
    expect(got.answers.map((a) => a.url)).toEqual([`https://www.${HOST}/en/p/1`]);
    expect(got.priceFrom).toBe('shown');
    expect(got.excerpts[0]?.text).toMatch(/"id":440001,"title":"Red".*"price":"149\.50"/);
  });
  it('are those of the trial that showed the price', () => {
    keep(1, '149.50');
    keep(2, '151.00');
    run(14_950, 15_100);
    const said = offers().map(({ price, read }) => [
      price.decimal,
      read.kept && read.file,
      read.kept && read.inVisibleText,
    ]);
    expect(said.sort()).toEqual([
      ['149.50', pagesFile('a1-mini.ca#1'), true],
      ['151.00', pagesFile('a1-mini.ca#2'), true],
    ]);
  });
  it('are all its shop gave until then when the price was not read again, and say so', () => {
    keep(1, '149.50', { reproduced: false, from: [] });
    run(14_950);
    const read = offers()[0]?.read;
    if (!read?.kept) throw new Error('not kept');
    expect([read.reproduced, read.answers.map((a) => a.place)]).toEqual([false, [1]]);
    expect(read.priceFrom).toBe('likely');
  });
  it('begin with the listing itself then, and leave the pages of other products out', () => {
    const at2 = at(2_000);
    const answer = (url: string, contentType: string, text: string) => ({
      ...{
        url: `https://${HOST}${url}`,
        finalUrl: `https://${HOST}${url}`,
        status: 200,
        contentType,
      },
      ...{ at: at2, cartCurrency: null, bytes: text.length, text, omitted: null },
    });
    const html = 'text/html; charset=utf-8';
    const put = (answers: ReturnType<typeof answer>[]) => {
      const pages = KeptPages.parse({
        ...{ formatVersion: 1, kind: 'search_pages', runId: 'r1', key: 'a1-mini.ca#1', answers },
        reads: [
          {
            ...{ listingId: 1, observationId: 1, url: `https://${HOST}/p/1`, reproduced: false },
            ...{ from: [], variant: null, identifiers: null, currency: 'CAD', figures: [] },
            place: null,
          },
        ],
      });
      writePages(dir, pages, null);
      writeReport(dir);
      const read = offers()[0]?.read;
      if (!read?.kept) throw new Error('not kept');
      return [read.answers.map((a) => a.place), read.inVisibleText];
    };
    run(14_950);
    const others = [
      answer('/p/2', html, pageOf('149.50')),
      answer('/wp-json/products', 'application/json', '{"price":"149.50"}'),
    ];
    // The price is what a buyer sees on another product's page, and not on this one.
    const own = [answer('/p/1', html, pageOf('149.50', null)), answer('/p/1.js', html, '{}')];
    expect(put([...others, ...own])).toEqual([[2, 3, 1], false]);
    expect(put(others)).toEqual([[0, 1], true]);
  });
  it('are missing with a reason, and the run is graded all the same', () => {
    expect(run(14_950).text).toContain('wall_p50: 10000 ms');
    expect(offers()[0]?.read).toEqual({
      kept: false,
      why: 'the run has no answers of this search',
    });
    keep(1, '149.50', { observationId: 9 });
    writeReport(dir);
    expect(offers()[0]?.read).toEqual({
      kept: false,
      why: 'no answers were kept for this price',
    });
    writeFileSync(path(pagesFile('a1-mini.ca#1')), 'cut');
    expect(writeReport(dir).text).toContain('wall_p50: 10000 ms');
    expect(offers()[0]?.read.kept).toBe(false);
  });
  it('change no unit, no fingerprint and no figure', () => {
    const labelled = () => {
      const file = readReview(path('review.json'));
      file.review = { ...file.review, reviewerId: 'l1', reviewedAt: at(0) };
      for (const o of offers()) {
        for (const l of file.products.flatMap((p) => p.listings)) {
          for (const mine of l.offers) if (mine.id === o.id) mine.label.priceCorrect = 'no';
        }
      }
      return file;
    };
    run(14_950);
    const before = labelled();
    keep(1, '149.50');
    writeReport(dir);
    const after = labelled();
    expect(after).not.toEqual(before);
    expect([after.state, after.fingerprint]).toEqual([before.state, before.fingerprint]);
    const figures = [before, after].map((file) => {
      write('review.json', file);
      return writeReport(dir).text;
    });
    expect(figures[0]).toContain('price_correctness: 0 plain share');
    expect(figures[1]).toBe(figures[0]);
  });

  it('are counted in the report, so that a run without them does not read like one with them', () => {
    /** The report without its lines on what was kept, and those lines. */
    const parts = (all: string) => {
      const [before = '', rest = ''] = all.split('What the stores answered, kept for the reviewer');
      const at = rest.indexOf('Review files of the run');
      return { figures: before + rest.slice(at), kept: rest.slice(0, at) };
    };
    const without = parts(run(14_950, 15_100).text);
    expect(without.kept).toContain('searches: 0 of 2 have them; MISSING for 2');
    expect(without.kept).toContain('prices of the current sample: 0 of 2 have their answers (0 ');
    expect(without.kept).toContain('headlines of trial 1: 0 of 1 have');
    keep(1, '149.50', { place: { answer: 1, from: 1, to: 2 } });
    const half = parts(writeReport(dir).text);
    expect(half.kept).toContain('searches: 1 of 2 have them; MISSING for 1');
    keep(2, '151.00', { reproduced: false, from: [], place: null });
    const all = parts(writeReport(dir).text);
    expect(all.kept).toContain('searches: 2 of 2 have them\n');
    expect(all.kept).toContain(
      'prices of the current sample: 2 of 2 have their answers (1 read again to the same price, 1 with its place in them)',
    );
    expect(all.kept).toContain('headlines of trial 1: 1 of 1 have');
    expect([half.figures, all.figures]).toEqual([without.figures, without.figures]);
    expect(JSON.parse(text('report.json')).evidence).toEqual({
      searches: { of: 2, kept: 2 },
      sampledPrices: { of: 2, kept: 2, reproduced: 1, placed: 1 },
      headlines: { of: 1, kept: 1, reproduced: 1, placed: 1 },
      overCap: 0,
    });
  });
  const posix = process.platform !== 'win32';
  it.runIf(posix)(
    'are in a review file that only its owner can read, as the kept answers are',
    () => {
      const mode = (name: string) => statSync(path(name)).mode & 0o777;
      keep(1, '149.50');
      run(14_950);
      expect([mode('review.json'), mode(pagesFile('a1-mini.ca#1'))]).toEqual([0o600, 0o600]);
      // One made before, and readable by all, is closed when it is made again.
      chmodSync(path('review.json'), 0o644);
      writeReport(dir);
      expect(mode('review.json')).toBe(0o600);
    },
  );
  it('are remarked on when they make the file larger than the review queue takes', () => {
    expect(QUEUE_LIMIT_BYTES).toBe(REVIEW_IMPORT_LIMIT_BYTES);
    const long = '7'.repeat(6_000);
    keep(1, '149.50');
    expect(run(14_950).text).not.toContain("the app's review queue takes");
    const rows = Array.from({ length: 900 }, (_, i) => row(i + 1, `s${i}.example`, 100));
    const titled = { ...record({ query: 'a1-mini', trial: 2, rows }), runId: 'r1' };
    const listings = titled.listings.map((l) => ({ ...l, title: long }));
    write('manifest.json', manifest({ trials: 2 }));
    appendEntry(dir, { ...titled, listings }, null);
    const { text: all } = writeReport(dir, { samples: { identity: 'all', price: 'all' } });
    const size = importBytes(JSON.parse(text('review.json')));
    expect(size).toBeGreaterThan(QUEUE_LIMIT_BYTES);
    expect(size).toBeLessThan(statSync(path('review.json')).size);
    expect(all).toContain(`review.json is ${size} bytes as it is sent to the app's review queue`);
  });
  it('are not in a file of version 5, whose labels still count and which is left as it is', () => {
    run(14_950);
    /** The file as version 5 wrote it. */
    const old = (labels: boolean) => {
      const file = JSON.parse(text('review.json'));
      const [p] = file.products;
      delete p.headline.read;
      delete p.listings[0].offers[0].read;
      delete p.listings[0].offers[0].inPriceSample;
      const { reviewerId, reviewedAt, rule, unlistedStores } = file.review;
      file.review = { reviewerId, reviewedAt, rule, unlistedStores };
      if (labels) {
        p.listings[0].offers[0].label.priceCorrect = 'yes';
        file.review = { ...file.review, reviewerId: 'l1', reviewedAt: at(0) };
      }
      return { ...file, formatVersion: 5 };
    };
    const [blank, labelled] = [old(false), old(true)];
    write('review.json', labelled);
    const bytes = text('review.json');
    const report = writeReport(dir);
    expect(report.refused).toBe(false);
    expect(report.text).toContain('price_correctness: 1 plain share (n = 1 ');
    expect(report.text).toContain('review file format 6 (the labels are of format 5), commit');
    expect(report.text).toContain('review.json (the one graded above): format 5; identity ');
    expect(text('review.json')).toBe(bytes);
    expect(offers()[0]?.read).toEqual({
      kept: false,
      why: 'the review file was made before answers were kept',
    });
    // One that is not whole is refused as it was in version 5, and nobody's labels are written over.
    const [p] = labelled.products;
    for (const broken of [
      { ...labelled, products: [{ ...p, headline: undefined }] },
      { ...labelled, products: [{ ...p, listings: [{ ...p.listings[0], offers: undefined }] }] },
      { ...labelled, products: [{ ...p, listings: [{ ...p.listings[0], offers: [null] }] }] },
      { ...labelled, products: [{ ...p, headline: { ...p.headline, read: { kept: false } } }] },
      { ...labelled, products: undefined },
      { ...labelled, review: { ...labelled.review, relationsChanged: 1 } },
    ]) {
      write('review.json', broken);
      const was = text('review.json');
      const after = writeReport(dir);
      expect(after.refused).toBe(true);
      expect(after.text).toContain('the review file is not valid');
      expect(text('review.json')).toBe(was);
      rmSync(path('review-current.json'));
    }
    // One without labels is made again, with what was kept.
    keep(1, '149.50');
    write('review.json', blank);
    writeReport(dir);
    expect(JSON.parse(text('review.json')).formatVersion).toBe(REVIEW_VERSION);
    expect(offers()[0]?.read.kept).toBe(true);
  });
});

describe('the note of the held-out runs', () => {
  const when = '2026-12-01T10:00:00.000Z';
  it('is read back, and stops a second run id', () => {
    expect(readHeldOut(dir)).toBeNull();
    markHeldOut('h1', when, null, dir);
    markHeldOut('h1', 'later', null, dir);
    expect(readHeldOut(dir)).toEqual({ runs: [{ id: 'h1', at: when }] });
    expect(heldOutProblem(readHeldOut(dir), 'h2', false)).toContain('h1');
    markHeldOut('h2', when, null, dir);
    expect(readHeldOut(dir)?.runs.map((r) => r.id)).toEqual(['h1', 'h2']);
  });
  it('is not written when it would hold the key', () => {
    expect(() => markHeldOut(KEY, when, KEY, dir)).toThrow(KeyLeak);
    expect(readHeldOut(dir)).toBeNull();
  });
});

describe('the manifest', () => {
  it('is refused in a version the graders do not know', () => {
    write('manifest.json', { ...manifest(), formatVersion: 3 });
    expect(() => readManifest(dir)).toThrow('manifest version 3');
    expect(() => writeReport(dir)).toThrow('manifest version 3');
  });
  it('binds a run id only once it is written, so a refused start can be tried again', () => {
    const refused = manifest({ allowUnknownCost: false });
    const again = manifest({ allowUnknownCost: true });
    expect(checkSetup(dir, refused)).toEqual(refused);
    expect(readManifest(dir)).toBeNull();
    expect(checkSetup(dir, again)).toEqual(again);
    writeManifest(dir, again, null);
    expect(readManifest(dir)).toEqual(again);
    expect(() => checkSetup(dir, refused)).toThrow('another allowUnknownCost');
    expect(() => writeManifest(dir, manifest({ runId: KEY }), KEY)).toThrow(KeyLeak);
  });
  it('takes a resume at another pace, and keeps every pace', () => {
    writeManifest(dir, manifest(), null);
    const next = checkSetup(dir, manifest({ paceMs: [360_000], createdAt: 'later' }));
    expect(next).toEqual(manifest({ paceMs: [5_000, 360_000] }));
  });
  it('names what a resume changed, products and markets included', () => {
    const was = manifest();
    expect(changedSetup(was, manifest({ createdAt: 'later' }))).toEqual([]);
    expect(changedSetup(was, manifest({ products: null, markets: ['CA', 'US'] }))).toEqual([
      'products',
      'markets',
    ]);
  });
});

describe('resuming', () => {
  const lines = (...all: string[]) => writeFileSync(path('searches.jsonl'), all.join('\n'));
  it('moves a half-written last line aside and goes on', () => {
    const good = JSON.stringify(trial(1));
    lines(good, good.slice(0, 40));
    expect(() => readEntries(dir)).toThrow('half-written');
    const { entries, partial } = resumeEntries(dir);
    expect([entries.searches.length, partial]).toEqual([1, true]);
    expect(text('searches.jsonl')).toBe(`${good}\n`);
    expect(text('searches.jsonl.partial')).toBe(`${good.slice(0, 40)}\n`);
    appendEntry(dir, trial(2), null);
    expect(readEntries(dir).searches).toHaveLength(2);
  });
  it('keeps a whole last line that only lacks its newline', () => {
    lines(JSON.stringify(trial(1)));
    expect(resumeEntries(dir).partial).toBe(false);
    appendEntry(dir, trial(2), null);
    expect(readEntries(dir).searches).toHaveLength(2);
  });
  it('stops at a bad line anywhere else', () => {
    lines(JSON.stringify(trial(1)).slice(0, 40), JSON.stringify(trial(2)), '');
    expect(() => resumeEntries(dir)).toThrow('line 1 is not JSON');
    lines(JSON.stringify(trial(1)).slice(0, 40), '');
    expect(() => resumeEntries(dir)).toThrow('line 1 is not JSON');
    expect(existsSync(path('searches.jsonl.partial'))).toBe(false);
  });
});

describe('a search that breaks the record', () => {
  const planned = { key: 'a1-mini.ca#1', query, trial: 1 };
  const base = { runId: 'r1', at: '2026-12-01T10:00:00.000Z', wallMs: 5 };
  it('still leaves a line, scrubbed, with what was wrong', () => {
    const raw = { ...trial(1), status: 'exploded', note: `x ${KEY}` };
    const clean = (s: string) => s.replaceAll(KEY, '[REDACTED]');
    const entry = toEntry(planned, base, raw, clean);
    expect(entry).toMatchObject({ kind: 'unrecordable', key: planned.key, wallMs: 5 });
    if (entry.kind !== 'unrecordable') throw new Error('recorded');
    expect(entry.error).toContain('status');
    expect(JSON.stringify(entry.raw)).toContain('exploded');
    expect(JSON.stringify(entry)).not.toContain(KEY);
    appendEntry(dir, entry, KEY);
    expect(readEntries(dir).unrecordable).toHaveLength(1);
  });
  it('leaves one without the data when that holds the key in base64', () => {
    const raw = { ...trial(1), query: Buffer.from(KEY).toString('base64') };
    appendEntry(
      dir,
      toEntry(planned, base, raw, (s) => s),
      KEY,
    );
    const { searches, unrecordable } = readEntries(dir);
    expect([searches.length, unrecordable[0]?.raw]).toEqual([0, null]);
    expect(unrecordable[0]?.error).toContain('key');
  });
  it('keeps a run of seven turns, as the tables hold it', () => {
    const usage = {
      inputTokens: 1,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 1,
      reasoningOutputTokens: 0,
      costSource: 'settings',
      costNanos: 5,
      costCurrency: 'USD',
    };
    const times = { startedAt: '2026-12-01T10:00:00.000Z', endedAt: '2026-12-01T10:00:01.000Z' };
    const run = runFromRows(
      { status: 'completed', turns: 7, budgetHits: [], maxTurns: 6, ...times, ...usage },
      [{ index: 0, payload: null, ...times, ...usage }],
      0,
    );
    expect(toEntry(planned, base, { ...trial(1), run }, (s) => s)).toMatchObject({
      kind: 'search',
      run: { record: { turns: 7, cost: { amountNanos: 5, currency: 'USD' } } },
    });
    expect(modelRun(5).record.cost).toEqual(run.record.cost);
  });
});

describe("a search's own log", () => {
  it('gives the last state of each store read', () => {
    const block = (blockId: number, host: string) => ({
      event: 'block',
      payload: { blockId, block: { type: 'store_read', host, state: 'reading' } },
    });
    const patch = (blockId: number, value: string) => ({
      event: 'patch',
      payload: { blockId, ops: [{ op: 'replace', path: '/state', value }] },
    });
    const other = { event: 'block', payload: { blockId: 9, block: { type: 'plan' } } };
    expect(
      storeReads([
        block(1, 'a.example'),
        other,
        block(2, 'b.example'),
        patch(1, 'walled'),
        patch(9, 'x'),
        block(3, 'c.example'),
        patch(3, 'priced'),
        { event: 'end', payload: {} },
      ]),
    ).toEqual([
      { host: 'a.example', state: 'walled' },
      { host: 'b.example', state: 'reading' },
      { host: 'c.example', state: 'priced' },
    ]);
  });
});

describe('the key', () => {
  it('is never written, plain or in base64', () => {
    const b64 = Buffer.from(KEY).toString('base64');
    const url = Buffer.from(KEY).toString('base64url');
    expect(b64.replaceAll('=', '')).not.toBe(url);
    for (const held of [KEY, b64, url, b64.replaceAll('=', '')]) {
      expect(() => writeChecked(path('f'), `a ${held} b`, KEY)).toThrow(KeyLeak);
      expect(existsSync(path('f'))).toBe(false);
    }
    writeChecked(path('f'), 'clean', KEY);
    expect(text('f')).toBe('clean');
  });
  it('is never appended either', () => {
    expect(() => appendChecked(path('f'), `a ${KEY}`, KEY)).toThrow(KeyLeak);
    expect(existsSync(path('f'))).toBe(false);
    writeFileSync(path('searches.jsonl'), `{"half": "${KEY}`);
    expect(() => resumeEntries(dir, KEY)).toThrow(KeyLeak);
    expect(existsSync(path('searches.jsonl.partial'))).toBe(false);
  });
  it('is read from the environment without the space around it', () => {
    expect(keyFrom({ CLAUDE_API_KEY: ` ${KEY}\n` })).toBe(KEY);
    for (const env of [{}, { CLAUDE_API_KEY: '' }, { CLAUDE_API_KEY: ' \n' }]) {
      expect(keyFrom(env)).toBeNull();
    }
  });
  it('is not found in the forms the README names as not looked for', () => {
    for (const form of [
      Buffer.from(`Bearer ${KEY}`).toString('base64'),
      KEY.toUpperCase(),
      KEY.replace('-', '\\u002d'),
    ]) {
      expect(holdsKey(form, KEY)).toBe(false);
    }
  });
  it('is not named by the refusal', () => {
    try {
      writeChecked(path('f'), KEY, KEY);
    } catch (error) {
      expect(String(error)).not.toContain(KEY);
    }
    expect.assertions(1);
  });
  it('stops a report that would hold it', () => {
    write('manifest.json', manifest());
    appendEntry(dir, trial(1, { status: 'completed' }), null);
    const leak = { ...trial(2), listings: [{ ...trial(2).listings[0], title: KEY }] };
    writeFileSync(path('searches.jsonl'), `${JSON.stringify(leak)}\n`);
    expect(() => writeReport(dir, { key: KEY })).toThrow(KeyLeak);
  });
});
