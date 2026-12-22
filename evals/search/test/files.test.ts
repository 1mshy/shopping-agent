import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendEntry,
  changedSetup,
  checkSetup,
  MANIFEST_VERSION,
  type Manifest,
  markHeldOut,
  readEntries,
  readHeldOut,
  readManifest,
  readReview,
  resumeEntries,
  writeManifest,
  writeReport,
} from '../lib/files.ts';
import { heldOutProblem, UsageError } from '../lib/options.ts';
import { runFromRows, storeReads, toEntry } from '../lib/record.ts';
import { appendChecked, holdsKey, KeyLeak, keyFrom, writeChecked } from '../lib/secret.ts';
import { loadSearchSet } from '../lib/set.ts';
import { modelRun, record, row } from './synthetic.ts';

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
  paceMs: 5_000,
  keepQueryCache: false,
  cancelAfterMs: null,
  allowDirty: false,
  allowUnknownCost: false,
  ...over,
});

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
      l.label = { relation: 'exact', priceCorrect: 'yes', note: null };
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
      paceMs: 1_234,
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
      '--pace-ms 1234',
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
    expect(writeReport(dir).text).toContain('identity_precision[offers]: 1 plain share');
    appendEntry(dir, trial(2), null);
    appendEntry(dir, trial(3), null);
    const after = writeReport(dir);
    expect(after.outdated).toBe(true);
    expect(after.text).toContain('identity_precision[offers]: not measured (');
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
      expect(after.outdated).toBe(true);
      expect(after.text).toContain(`the current sample is in ${path(name)}: label it`);
      expect(after.text).toContain(`--labels ${path(name)}`);
      kept.push(label(name));
      const labelled = writeReport(dir, { labels: path(name) });
      expect(labelled.outdated).toBe(false);
      expect(labelled.text).toContain('identity_precision[offers]: 1 plain share');
    }
    const names = ['review.json', 'review-current.json', 'review-current-2.json'];
    expect(names.map((n) => readReview(path(n)))).toEqual(kept);
    expect(existsSync(path('review-current-3.json'))).toBe(false);
  });
  it('refuses the labels of another run', () => {
    report({}, 1);
    label('review.json');
    write('other.json', { ...readReview(path('review.json')), id: 'r2' });
    expect(() => writeReport(dir, { labels: path('other.json') })).toThrow('of run r2, not r1');
  });
  it('asks plainly for the reviewer of a labelled file', () => {
    report({}, 1);
    const file = label('review.json');
    write('review.json', { ...file, review: { ...file.review, reviewerId: null } });
    let error: unknown;
    try {
      writeReport(dir);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(UsageError);
    expect(String(error)).toContain('a labelled file says who reviewed it');
    expect(String(error)).not.toContain('"code"');
  });
  it('says when it could not look for the key', () => {
    const words = 'not checked for the model key';
    expect(report({}, 1)).toContain(words);
    expect(writeReport(dir, { key: KEY }).text).not.toContain(words);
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
    write('manifest.json', { ...manifest(), formatVersion: 1 });
    expect(() => readManifest(dir)).toThrow('manifest version 1');
    expect(() => writeReport(dir)).toThrow('manifest version 1');
  });
  it('binds a run id only once it is written, so a refused start can be tried again', () => {
    const refused = manifest({ allowUnknownCost: false });
    const again = manifest({ allowUnknownCost: true });
    expect(checkSetup(dir, refused)).toBe('new');
    expect(readManifest(dir)).toBeNull();
    expect(checkSetup(dir, again)).toBe('new');
    writeManifest(dir, again, null);
    expect(readManifest(dir)).toEqual(again);
    expect(checkSetup(dir, again)).toBe('same');
    expect(() => checkSetup(dir, refused)).toThrow('another allowUnknownCost');
    expect(() => writeManifest(dir, manifest({ runId: KEY }), KEY)).toThrow(KeyLeak);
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
