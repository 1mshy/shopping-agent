// The report's text: every figure with its n, "not measured" where n is 0, no pass or fail.
import type { Grader, Manifest, ReviewFileLine } from './files.ts';
import type { Assertion, Figure, Grades } from './graders.ts';
import type { Evidence, KeptPrices } from './pages.ts';
import { type LabellingCounts, REVIEW_VERSION } from './review.ts';

const number = (value: number) => String(Number(value.toPrecision(6)));

export function describeFigure(f: Figure): string {
  const target = f.target === undefined ? '' : `; gate ${f.target}`;
  const note = f.note ? ` [${f.note}]` : '';
  const tiers = (f.tiers ?? []).map((t) => `\n      ${t.tier}: ${t.right} right, ${t.wrong} wrong`);
  const table =
    tiers.length === 0 ? '' : `\n    labelled, by who decided the row (no gate)${tiers.join('')}`;
  if (f.estimate !== undefined) {
    const { share, limit, units } = f.estimate;
    return `${f.name}: estimate ${number(share)}, lower limit ${number(limit / units)} (${limit} of ${units}) (n = ${f.n} labelled of ${units} ${f.of}${target}, read on the lower limit)${note}${table}`;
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
  return `${f.name}: ${value} (n = ${f.n} ${f.of}${target})${note}${table}`;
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

/** A label gate's figure in a few words, for the list of review files. */
function briefFigure(f: Figure): string {
  if (f.estimate !== undefined) {
    const { share, limit, units } = f.estimate;
    return `${f.name} estimate ${number(share)}, lower limit ${number(limit / units)} (${limit} of ${units}) (n = ${f.n})`;
  }
  if (typeof f.value === 'number') return `${f.name} ${number(f.value)} ${f.unit} (n = ${f.n})`;
  return `${f.name} not measured${f.why === undefined ? '' : ` (${f.why})`}`;
}

const describePrices = ({ of, kept, reproduced, placed }: KeptPrices) =>
  `${kept} of ${of} have their answers (${reproduced} read again to the same price, ${placed} with its place in them)`;

/** Whether the labels of the run's prices could be made by what the stores answered. */
function describeEvidence({ searches, sampledPrices, headlines, overCap }: Evidence): string[] {
  const { of, kept } = searches;
  return [
    `  searches: ${kept} of ${of} have them${kept < of ? `; MISSING for ${of - kept}, whose prices can only be checked by the page of today` : ''}`,
    `  prices of the current sample: ${describePrices(sampledPrices)}`,
    `  headlines of trial 1: ${describePrices(headlines)}`,
    `  answers without their text because their search held too much: ${overCap}`,
  ];
}

/** How the labelling went, as the review queue counted it; nothing when it counted nothing. */
function describeCounts(counted: LabellingCounts | null | undefined): string[] {
  if (counted == null) return [];
  const { relationsChanged, bestOffersChanged, relationsAfterExport } = counted;
  const said = [
    [relationsChanged, 'listings given another relation after their first'],
    [bestOffersChanged, 'pairs given another best offer after their headline was shown'],
    [relationsAfterExport, 'listings first given a relation after an unfinished export'],
  ].filter(([n]) => n !== null);
  if (said.length === 0) return [];
  return [`  the review queue counted (no gate): ${said.map((s) => s.join(' ')).join(', ')}`];
}

function describeReviewFile(r: ReviewFileLine): string {
  const name = `${r.file}${!r.graded ? '' : r.problem === null ? ' (the one graded above)' : ' (the one to be graded)'}`;
  const sizes =
    r.samples === null
      ? 'sizes not readable'
      : `identity ${r.samples.identity}, price ${r.samples.price}`;
  const other = r.version !== null && r.version !== REVIEW_VERSION;
  const holds = [
    ...(other ? [`format ${r.version}`] : []),
    ...(r.labels !== null || r.samples !== null ? [sizes] : []),
    ...(r.labels !== null ? [`${r.labels} labels`] : []),
  ].join('; ');
  const gives =
    r.problem === null
      ? r.figures.map((f) => `\n      ${briefFigure(f)}`).join('')
      : `\n      cannot be used: ${r.problem}`;
  return `${name}${holds === '' ? '' : `: ${holds}`}${gives}`;
}

/** Every option that selects or alters the searches, as it would be typed. */
function setupLines(m: Manifest): string[] {
  const flag = (name: string, on: boolean, off: string) => (on ? name : off);
  return [
    `  --split ${m.split === 'dev' ? 'dev' : 'heldout'} --products ${m.products?.join(',') ?? '(all)'} --markets ${m.markets.join(',')} --trials ${m.trials}`,
    `  ${m.model === null ? '--rules-only (no model step)' : `--model ${m.model}`}`,
    `  ${flag('--no-web-search', !m.webSearch, 'web search on')}; ${flag('--no-engine-wait', !m.engineWait, 'waits for the engine buckets')}; --pace-ms ${m.paceMs.join(', ')} (one an invocation); ${flag('--keep-query-cache', m.keepQueryCache, 'fresh query cache for every search')}; ${m.cancelAfterMs === null ? 'no search cancelled' : `--cancel-after-ms ${m.cancelAfterMs}`}`,
    ...(m.allowDirty ? ['  --allow-dirty: the commit does not say what ran'] : []),
    ...(m.allowUnknownCost
      ? ['  --allow-unknown-cost: the money cap may not have been enforced']
      : []),
  ];
}

export function formatReport(
  manifest: Manifest,
  grader: Grader,
  selected: number,
  grades: Grades,
  labelled: readonly Figure[],
  reviewFiles: readonly ReviewFileLine[],
  evidence: Evidence,
  remarks: readonly string[] = [],
): string {
  const recorded = Number(grades.counts.searches) + Number(grades.counts.unrecordable);
  const graded = reviewFiles.find((f) => f.graded && f.problem === null);
  const labels = graded?.version ?? null;
  const older =
    labels === null || labels === grader.reviewVersion
      ? ''
      : ` (the labels are of format ${labels})`;
  return [
    `run ${manifest.runId}: matcher ${manifest.matcherVersion}, commit ${manifest.commit ?? 'unknown'}`,
    `graded with page key ${grader.pageKeyVersion}, review file format ${grader.reviewVersion}${older}, commit ${grader.commit ?? 'unknown'}`,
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
    ...describeCounts(graded?.counted),
    'What the stores answered, kept for the reviewer',
    ...describeEvidence(evidence),
    'Review files of the run, whichever is graded (one deleted, renamed or moved cannot be listed)',
    ...reviewFiles.map((f) => `  ${describeReviewFile(f)}`),
    ...remarks,
  ].join('\n');
}
