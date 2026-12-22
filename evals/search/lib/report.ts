// The report's text: every figure with its n, "not measured" where n is 0, no pass or fail.
import type { Manifest } from './files.ts';
import type { Assertion, Figure, Grades } from './graders.ts';

const number = (value: number) => String(Number(value.toPrecision(6)));

export function describeFigure(f: Figure): string {
  const target = f.target === undefined ? '' : `; gate ${f.target}`;
  const note = f.note ? ` [${f.note}]` : '';
  if (f.estimate !== undefined) {
    const { value, lowerBound, rows, unlabelled, parts } = f.estimate;
    const share =
      value === null ? `not measured for ${unlabelled} of ${rows} rows` : `${number(value)}`;
    const on = f.target === undefined ? '' : `${target}, read on the lower bound`;
    const lines = parts.map(
      (p) =>
        `\n    ${p.name}: ${p.right} right of ${p.labelled} labelled offers, standing for ${p.rows} of the ${rows} rows`,
    );
    return `${f.name}: estimate ${share}, lower bound ${number(lowerBound)} (n = ${f.n} ${f.of}${on})${note}${lines.join('')}`;
  }
  if (f.value === null && f.why !== undefined) {
    return `${f.name}: not measured (${f.why}${target})${note}`;
  }
  const value =
    f.value === null
      ? 'not measured'
      : typeof f.value === 'string'
        ? f.value
        : `${number(f.value)} ${f.unit}`;
  return `${f.name}: ${value} (n = ${f.n} ${f.of}${target})${note}`;
}

export function describeAssertion(a: Assertion): string {
  const held =
    a.n === 0
      ? 'not measured'
      : a.violations.length === 0
        ? 'no violation'
        : `${a.violations.length} VIOLATIONS`;
  const lines = a.violations.slice(0, 20).map((v) => `\n    ${v}`);
  const more = a.violations.length > 20 ? `\n    and ${a.violations.length - 20} more` : '';
  return `${a.name}: ${held} (n = ${a.n} ${a.of})${a.note ? ` [${a.note}]` : ''}${lines.join('')}${more}`;
}

/** Every option that selects or alters the searches, as it would be typed. */
function setupLines(m: Manifest): string[] {
  const flag = (name: string, on: boolean, off: string) => (on ? name : off);
  return [
    `  --split ${m.split === 'dev' ? 'dev' : 'heldout'} --products ${m.products?.join(',') ?? '(all)'} --markets ${m.markets.join(',')} --trials ${m.trials}`,
    `  ${m.model === null ? '--rules-only (no model step)' : `--model ${m.model}`}`,
    `  ${flag('--no-web-search', !m.webSearch, 'web search on')}; ${flag('--no-engine-wait', !m.engineWait, 'waits for the engine buckets')}; --pace-ms ${m.paceMs}; ${flag('--keep-query-cache', m.keepQueryCache, 'fresh query cache for every search')}; ${m.cancelAfterMs === null ? 'no search cancelled' : `--cancel-after-ms ${m.cancelAfterMs}`}`,
    ...(m.allowDirty ? ['  --allow-dirty: the commit does not say what ran'] : []),
    ...(m.allowUnknownCost
      ? ['  --allow-unknown-cost: the money cap may not have been enforced']
      : []),
  ];
}

export function formatReport(
  manifest: Manifest,
  selected: number,
  grades: Grades,
  labelled: readonly Figure[],
  remarks: readonly string[] = [],
): string {
  const recorded = Number(grades.counts.searches) + Number(grades.counts.unrecordable);
  return [
    `run ${manifest.runId}: matcher ${manifest.matcherVersion}, commit ${manifest.commit ?? 'unknown'}`,
    ...setupLines(manifest),
    recorded < selected
      ? `INCOMPLETE: ${recorded} of the ${selected} selected searches are recorded; nothing below speaks for the others`
      : `${recorded} searches recorded, all that were selected`,
    'Counts',
    ...Object.entries(grades.counts).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`),
    'Figures (the median of an even count is the mean of the middle two)',
    ...grades.figures.map((f) => `  ${describeFigure(f)}`),
    'Assertions',
    ...grades.assertions.map((a) => `  ${describeAssertion(a)}`),
    'Gates that need labels',
    ...labelled.map((f) => `  ${describeFigure(f)}`),
    ...remarks,
  ].join('\n');
}
