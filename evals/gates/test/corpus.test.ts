import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gateOf, verdictOf } from '../lib/checks.ts';
import {
  BASELINE_FILE,
  type Baseline,
  CORPUS_DIR,
  type CorpusPrint,
  canonical,
  categoryOf,
  compareCorpus,
  corpusText,
  fingerprintOf,
  folderHash,
  GAPS,
  readCorpus,
  readResults,
} from '../lib/corpus.ts';
import { openRun, runIdProblem } from '../lib/record.ts';

const PRINT: CorpusPrint = {
  harness: 'h',
  areas: {
    money: { files: 'f1', cases: { a: 'currency:1', b: 'currency:2' } },
    match: { files: 'f2', cases: { c: 'variant:3', d: 'other:4' } },
    old: { files: 'f3', cases: { e: 'stale:5' } },
    made: { files: 'f4', cases: { f: 'fabricated:6' } },
  },
};
const baseline: Baseline = {
  formatVersion: 1,
  commit: 'c0',
  ruling: 'the first',
  fingerprint: fingerprintOf(PRINT),
  ...PRINT,
};
const AREAS = '/repo/evals/corpus/areas';
/** A runner's report in which every case of PRINT passed, but for what is given. */
const report = (statuses: Record<string, string | null> = {}) => ({
  testResults: Object.entries(PRINT.areas).map(([area, { cases }]) => ({
    name: `${AREAS}/${area}/${area}.test.ts`,
    assertionResults: [
      ...Object.keys(cases).flatMap((id) => {
        const status = statuses[id] === undefined ? 'passed' : statuses[id];
        const suite = `corpus: ${area} (implemented)`;
        return status === null ? [] : [{ ancestorTitles: [suite], title: id, status }];
      }),
      { ancestorTitles: ['beside'], title: `${area} beside`, status: 'passed' },
    ],
  })),
});
const judge = (now: CorpusPrint = PRINT, statuses?: Record<string, string | null>) =>
  compareCorpus(baseline, now, readResults(report(statuses), AREAS));
const failing = (r: ReturnType<typeof judge>) =>
  r.checks.filter((c) => verdictOf(c) !== 'pass').flatMap((c) => [c.name, ...c.violations]);
const withCases = (area: string, cases: Record<string, string>): CorpusPrint => ({
  ...PRINT,
  areas: { ...PRINT.areas, [area]: { files: PRINT.areas[area]?.files ?? '', cases } },
});

describe('the corpus against its baseline', () => {
  it('passes when every case is there, unedited, and passed', () => {
    const r = judge();
    expect(gateOf(r.checks)).toBe('pass');
    expect(r.counts.map((c) => `${c.category} ${c.passed}/${c.cases}`)).toEqual([
      'currency 2/2',
      'variant 1/1',
      'stale 1/1',
      'fabricated 1/1',
      'other 1/1',
    ]);
  });

  it.each([
    ['failed', 'ended failed'],
    ['pending', 'ended pending'],
    ['skipped', 'ended skipped'],
    [null, 'did not run'],
  ])('counts a case that is %s as a regression of its category', (status, words) => {
    const r = judge(PRINT, { a: status });
    expect(failing(r)).toEqual(['no_currency_regression', `money a: ${words}`]);
    expect(r.counts[0]).toEqual({ category: 'currency', cases: 2, passed: 1 });
  });

  it('counts a case that was edited or removed, whatever it did', () => {
    expect(failing(judge(withCases('match', { c: 'variant:9', d: 'other:4' })))).toEqual([
      'no_variant_regression',
      'match c: was edited since the baseline',
    ]);
    // Moved out of the critical words: the baseline's word counts.
    expect(failing(judge(withCases('match', { c: 'other:3', d: 'other:4' })))).toEqual([
      'no_variant_regression',
      'match c: was edited since the baseline',
    ]);
    expect(failing(judge(withCases('old', {})))).toEqual([
      'no_stale_regression',
      'old e: is missing from the corpus',
    ]);
    expect(failing(judge(PRINT, { d: 'failed' }))).toEqual([
      'other_cases_hold',
      'match d: ended failed',
    ]);
  });

  it('fails when what judges the cases was edited, or an area is gone', () => {
    const made = { files: 'other', cases: { f: 'fabricated:6' } };
    const edited = judge({ harness: 'x', areas: { ...PRINT.areas, made } });
    expect(failing(edited)).toEqual([
      'the_judging_code_is_the_baselines',
      'harness.ts: was edited since the baseline',
      'made: a file of it (cases, saved pages, contract or test) was edited since the baseline',
    ]);
    const { made: _gone, ...areas } = PRINT.areas;
    expect(failing(judge({ harness: 'h', areas }))).toContain('made: is missing');
  });

  it('names what was added and does not count it', () => {
    const r = judge(withCases('old', { e: 'stale:5', new: 'stale:7' }));
    expect(r.added).toEqual(['old new']);
    expect(r.counts[2]).toEqual({ category: 'stale', cases: 1, passed: 1 });
  });

  it('fails on a baseline edited by hand, and on a test beside the cases', () => {
    const results = readResults(report(), AREAS);
    const byHand = compareCorpus({ ...baseline, fingerprint: 'x' }, PRINT, results);
    expect(failing(byHand)[0]).toBe('the_baseline_is_whole');
    const others = [{ name: 'beside', status: 'failed' }];
    expect(failing(compareCorpus(baseline, PRINT, { ...results, others }))).toEqual([
      'tests_beside_the_cases_hold',
      'beside: ended failed',
    ]);
  });

  it('is not measured with no case of a category', () => {
    const { old: _old, ...areas } = PRINT.areas;
    const none = { ...baseline, areas, fingerprint: fingerprintOf({ harness: 'h', areas }) };
    const r = compareCorpus(none, PRINT, readResults(report(), AREAS));
    expect(gateOf(r.checks)).toBe('not_measured');
  });

  it('prints the count, both fingerprints and the two gaps', () => {
    const text = corpusText(judge());
    for (const part of ['currency: 2 of 2 pass', baseline.fingerprint, 'taken at c0', ...GAPS]) {
      expect(text).toContain(part);
    }
  });
});

describe('the runner report', () => {
  it('keeps the worst of a case seen twice, and only this checkout', () => {
    const [first] = report().testResults;
    const twice = {
      testResults: [first, ...report({ a: 'failed' }).testResults, first].map((r) => r),
    };
    expect(readResults(twice, AREAS).cases.get('money')?.get('a')).toBe('failed');
    expect(readResults(report(), '/elsewhere/areas').cases.size).toBe(0);
  });

  it('names a file no test ran in', () => {
    const broken = { testResults: [{ name: `${AREAS}/x/x.test.ts`, assertionResults: [] }] };
    expect(readResults(broken, AREAS).others).toEqual([
      { name: 'x/x.test.ts', status: 'no test ran in it' },
    ]);
  });
});

describe('fingerprints', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'dasher-gates-test-'));
    made.push(dir);
    return dir;
  };

  it('do not hang on the order of keys, and refuse what JSON would drop', () => {
    expect(canonical({ b: 1, a: [2, null] })).toBe(canonical({ a: [2, null], b: 1 }));
    expect(canonical({ a: undefined })).toBe('{}');
    expect(canonical({ a: 1 })).not.toBe(canonical({ a: '1' }));
    expect(() => canonical({ a: () => 1 })).toThrow('no canonical form');
    expect(() => canonical({ a: new Map() })).toThrow('no canonical form');
  });

  it('see one byte of one file of an area', () => {
    const dir = join(temp(), 'area');
    cpSync(join(CORPUS_DIR, 'areas/stale-read'), dir, { recursive: true });
    const before = folderHash(dir);
    expect(before).toBe(folderHash(join(CORPUS_DIR, 'areas/stale-read')));
    writeFileSync(join(dir, 'cases.ts'), ' ', { flag: 'a' });
    expect(folderHash(dir)).not.toBe(before);
  });

  it('give each case of the corpus its word', () => {
    expect(categoryOf('currency-resolution', {})).toBe('currency');
    expect(categoryOf('match-title-rules', { expected: { relation: 'variant' } })).toBe('variant');
    expect(categoryOf('match-title-rules', { expected: { relation: 'exact' } })).toBe('other');
    expect(categoryOf('listing-key', { expected: { relation: 'variant' } })).toBe('other');
  });

  it('hold in the committed baseline, whose areas are all in the corpus', async () => {
    expect(existsSync(BASELINE_FILE)).toBe(true);
    const held = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as Baseline;
    expect(fingerprintOf(held)).toBe(held.fingerprint);
    const { print } = await readCorpus();
    expect(Object.keys(print.areas)).toEqual(expect.arrayContaining(Object.keys(held.areas)));
  });
});

describe('a run folder', () => {
  it('is used once, under a plain name', () => {
    const out = mkdtempSync(join(tmpdir(), 'dasher-gates-test-'));
    try {
      expect(openRun('one', out)).toBe(join(out, 'one'));
      expect(() => openRun('one', out)).toThrow('EEXIST');
      expect(() => openRun('../two', out)).toThrow('a run id is');
      expect(runIdProblem('outage-20261222t101010')).toBeNull();
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
