// Gate 4, "zero critical regressions (currency, variant, stale, fabricated) on the frozen corpus":
// the count the test suite does not give. Every case of the corpus runs in `pnpm test`; this adds
// which of the plan's four words each case stands for, and a committed fingerprint (baseline.json),
// so a case that was edited, removed or skipped counts as a regression and not as silence.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { loadAreas } from '../../corpus/count.ts';
import type { AreaStatus } from '../../corpus/harness.ts';
import { type Check, check, checkLines, gateOf, verdictText } from './checks.ts';

export const CORPUS_DIR = join(import.meta.dirname, '../../corpus');
export const BASELINE_FILE = join(import.meta.dirname, '../baseline.json');
export const BASELINE_VERSION = 1;

/** The plan's four words, and the cases that stand for none of them. */
export const CATEGORIES = ['currency', 'variant', 'stale', 'fabricated', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];
export const CRITICAL = CATEGORIES.filter((c) => c !== 'other');

/** Areas whose every case is of one critical category (the orchestrator's ruling, 2026-12-22). */
const AREA_CATEGORY: Readonly<Record<string, Category>> = {
  'currency-resolution': 'currency',
  'converted-price-refusal': 'currency',
  'known-failure-converted-currency': 'currency',
  'shopify-market-prefix': 'currency',
  'regional-url': 'currency',
  'known-failure-wrong-variant': 'variant',
  'stale-read': 'stale',
  'known-failure-financing-price': 'fabricated',
  'known-failure-coupon-missed': 'fabricated',
  'price-text-parsing': 'fabricated',
};
/** Of these only the cases whose one expected relation is `variant`. */
const MATCH_AREAS: ReadonlySet<string> = new Set([
  'match-identifiers',
  'match-owner-rulings',
  'match-title-rules',
]);

/** What the count does not hold. Printed beside it every time. */
export const GAPS = [
  'no corpus case holds a figure invented by a model: what keeps one out is tested in apps/server/test/search/model-steps.test.ts, outside the corpus',
  "no corpus case covers another variant's price read onto the right listing: the known-failure-wrong-variant area holds the matching half only",
] as const;

export function categoryOf(areaId: string, c: unknown): Category {
  if (MATCH_AREAS.has(areaId)) {
    const expected = (c as { expected?: { relation?: unknown } }).expected;
    return expected?.relation === 'variant' ? 'variant' : 'other';
  }
  return AREA_CATEGORY[areaId] ?? 'other';
}

const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');

/** JSON with sorted keys. Throws for what JSON would drop without a word: a function, a symbol. */
export function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : `"${value}"`;
  if (value instanceof Uint8Array) return `bytes:${sha(value)}`;
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v ?? null)).join(',')}]`;
  if (typeof value === 'object') {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(`a case holds a ${value.constructor.name}, which has no canonical form`);
    }
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  throw new TypeError(`a case holds a ${typeof value}, which has no canonical form`);
}

export interface AreaPrint {
  /** Every file of the area's folder: its cases, its saved pages, and the test that judges them. */
  readonly files: string;
  /** Case id to `<category>:<hash of the case>`. */
  readonly cases: Readonly<Record<string, string>>;
}
export interface CorpusPrint {
  /** The corpus's own harness, which decides what passing is. */
  readonly harness: string;
  readonly areas: Readonly<Record<string, AreaPrint>>;
}
export interface Baseline extends CorpusPrint {
  readonly formatVersion: number;
  /** The commit it was taken at, and why it was last changed. */
  readonly commit: string;
  readonly ruling: string;
  readonly fingerprint: string;
}

export const fingerprintOf = ({ harness, areas }: CorpusPrint): string =>
  sha(canonical({ harness, areas }));

/** The hash of every file under a folder, names included, in one order. */
export function folderHash(dir: string): string {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .map((file) => ({ name: relative(dir, file).split(sep).join('/'), file }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  return sha(files.map(({ name, file }) => `${name}\0${sha(readFileSync(file))}\n`).join(''));
}

/** The corpus as it stands in this checkout. */
export async function readCorpus(): Promise<{
  readonly print: CorpusPrint;
  readonly statuses: Readonly<Record<string, AreaStatus>>;
}> {
  const areas: Record<string, AreaPrint> = {};
  const statuses: Record<string, AreaStatus> = {};
  for (const area of await loadAreas()) {
    statuses[area.id] = area.status;
    areas[area.id] = {
      files: folderHash(join(CORPUS_DIR, 'areas', area.id)),
      cases: Object.fromEntries(
        area.cases.map((c) => [c.id, `${categoryOf(area.id, c)}:${sha(canonical(c))}`]),
      ),
    };
  }
  return { print: { harness: sha(readFileSync(join(CORPUS_DIR, 'harness.ts'))), areas }, statuses };
}

/** What the test runner's JSON report says of each case, by area and case id. */
export type Results = ReadonlyMap<string, ReadonlyMap<string, string>>;

interface VitestReport {
  readonly testResults: readonly {
    readonly name: string;
    readonly status?: string;
    readonly message?: string;
    readonly assertionResults: readonly {
      readonly ancestorTitles: readonly string[];
      readonly title: string;
      readonly status: string;
    }[];
  }[];
}

const SUITE = /^corpus: ([a-z0-9-]+) \((?:implemented|pending)\)$/;

/**
 * The results of this checkout's area tests. A case seen twice keeps its worst status, so a second
 * copy cannot hide a failure. `others`: tests beside the cases, and files that did not load.
 */
export function readResults(
  report: unknown,
  areasDir: string = join(CORPUS_DIR, 'areas'),
): { readonly cases: Results; readonly others: readonly { name: string; status: string }[] } {
  const cases = new Map<string, Map<string, string>>();
  const others: { name: string; status: string }[] = [];
  // The report writes its paths with `/` on Windows too.
  const areas = `${areasDir.split(sep).join('/')}/`;
  for (const file of (report as VitestReport).testResults) {
    if (!file.name.startsWith(areas)) continue;
    if (file.assertionResults.length === 0) {
      others.push({ name: file.name.slice(areas.length), status: 'no test ran in it' });
    }
    for (const t of file.assertionResults) {
      const area = SUITE.exec(t.ancestorTitles.at(-1) ?? '')?.[1];
      if (area === undefined) {
        others.push({ name: t.title, status: t.status });
        continue;
      }
      const of = cases.get(area) ?? new Map<string, string>();
      cases.set(area, of);
      const was = of.get(t.title);
      if (was === undefined || was === 'passed') of.set(t.title, t.status);
    }
  }
  return { cases, others };
}

export interface CorpusReport {
  readonly fingerprint: string;
  readonly baseline: Pick<Baseline, 'commit' | 'ruling' | 'fingerprint'>;
  readonly counts: readonly { category: Category; cases: number; passed: number }[];
  /** Cases the baseline does not hold: not counted, and one that does not pass fails the drill. */
  readonly added: readonly { readonly where: string; readonly broke: string | null }[];
  readonly checks: readonly Check[];
  readonly gaps: readonly string[];
}

export function compareCorpus(
  baseline: Baseline,
  now: CorpusPrint,
  results: ReturnType<typeof readResults>,
  statuses: Readonly<Record<string, AreaStatus>>,
): CorpusReport {
  const split = (print: string) => {
    const [category, hash] = print.split(':') as [Category, string];
    return { category, hash };
  };
  /** What the runner says of a case that is there; nothing of a pending area has passed. */
  const ranAs = (area: string, id: string): string | null => {
    if (statuses[area] === 'pending') return 'its area is pending, so nothing implements it';
    const status = results.cases.get(area)?.get(id);
    return status === undefined ? 'did not run' : status === 'passed' ? null : `ended ${status}`;
  };
  const added = Object.entries(now.areas).flatMap(([area, { cases: held }]) =>
    Object.keys(held)
      .filter((id) => baseline.areas[area]?.cases[id] === undefined)
      .map((id) => ({ where: `${area} ${id}`, broke: ranAs(area, id) })),
  );
  const cases = Object.entries(baseline.areas).flatMap(([area, was]) =>
    Object.entries(was.cases).map(([id, print]) => {
      const current = now.areas[area]?.cases[id];
      const broke =
        current === undefined
          ? 'is missing from the corpus'
          : current !== print
            ? 'was edited since the baseline'
            : ranAs(area, id);
      return { where: `${area} ${id}`, category: split(print).category, broke };
    }),
  );
  const of = (category: Category) => cases.filter((c) => c.category === category);
  const areaIds = Object.keys(baseline.areas);
  return {
    fingerprint: fingerprintOf(now),
    baseline: {
      commit: baseline.commit,
      ruling: baseline.ruling,
      fingerprint: baseline.fingerprint,
    },
    counts: CATEGORIES.map((category) => ({
      category,
      cases: of(category).length,
      passed: of(category).filter((c) => c.broke === null).length,
    })),
    added,
    checks: [
      ...CATEGORIES.map((category) =>
        check(
          category === 'other' ? 'other_cases_hold' : `no_${category}_regression`,
          category === 'other' ? 'cases of no critical category' : `${category} cases`,
          of(category),
        ),
      ),
      check('the_judging_code_is_the_baselines', 'area folders and the corpus harness', [
        {
          where: 'harness.ts',
          broke: baseline.harness === now.harness ? null : 'was edited since the baseline',
        },
        ...areaIds.map((area) => ({
          where: area,
          broke:
            now.areas[area] === undefined
              ? 'is missing'
              : now.areas[area].files === baseline.areas[area]?.files
                ? null
                : 'a file of it (cases, saved pages, contract or test) was edited since the baseline',
        })),
      ]),
      check(
        'tests_beside_the_cases_hold',
        "tests of the areas' files that are no case",
        results.others.map(({ name, status }) => ({
          where: name,
          broke: status === 'passed' ? null : `ended ${status}`,
        })),
      ),
      // With none there is no clause, rather than one that is not measured.
      ...(added.length === 0
        ? []
        : [check('cases_outside_the_baseline_hold', 'cases the baseline does not hold', added)]),
      check(
        'no_area_is_pending',
        'areas',
        Object.entries(statuses).map(([where, status]) => ({
          where,
          broke: status === 'pending' ? 'is pending: its subject is not implemented' : null,
        })),
      ),
      check('the_baseline_is_whole', 'baseline files', [
        {
          where: 'baseline.json',
          broke:
            fingerprintOf(baseline) === baseline.fingerprint
              ? null
              : 'its fingerprint is not that of what it holds',
        },
      ]),
    ],
    gaps: GAPS,
  };
}

export function corpusText(r: CorpusReport): string {
  const critical = r.counts.filter((c) => c.category !== 'other');
  const sum = (key: 'cases' | 'passed') => critical.reduce((t, c) => t + c[key], 0);
  return [
    `Gate 4, zero critical regressions on the frozen corpus: ${verdictText(gateOf(r.checks))}`,
    ...r.counts.map(({ category, cases, passed }) => `  ${category}: ${passed} of ${cases} pass`),
    `  critical in all: ${sum('passed')} of ${sum('cases')}; the corpus: ${r.counts.reduce((t, c) => t + c.passed, 0)} of ${r.counts.reduce((t, c) => t + c.cases, 0)}`,
    `  corpus fingerprint ${r.fingerprint}`,
    `  baseline fingerprint ${r.baseline.fingerprint}, taken at ${r.baseline.commit} (${r.baseline.ruling})`,
    ...(r.added.length === 0
      ? []
      : [
          `  ${r.added.length} cases are not in the baseline and not counted; of them ${r.added.filter((a) => a.broke !== null).length} do not pass`,
        ]),
    'What the count does not hold',
    ...r.gaps.map((g) => `  - ${g}`),
    'Checks',
    ...checkLines(r.checks),
  ].join('\n');
}
