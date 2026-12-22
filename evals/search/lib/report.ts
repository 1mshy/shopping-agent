// The report's text: every figure with its n, "not measured" where n is 0, no pass or fail.
import type { Manifest } from './files.ts';
import type { Assertion, Figure, Grades } from './graders.ts';

const number = (value: number) => String(Number(value.toPrecision(6)));

export function describeFigure(f: Figure): string {
  const value = f.value === null ? 'not measured' : `${number(f.value)} ${f.unit}`;
  const target = f.target === undefined ? '' : `; gate ${f.target}`;
  return `${f.name}: ${value} (n = ${f.n} ${f.of}${target})${f.note ? ` [${f.note}]` : ''}`;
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

export function formatReport(
  manifest: Manifest,
  grades: Grades,
  labelled: readonly Figure[],
): string {
  return [
    `run ${manifest.runId}: split ${manifest.split}, ${manifest.model ?? 'rules only'}, matcher ${manifest.matcherVersion}, commit ${manifest.commit ?? 'unknown'}`,
    'Counts',
    ...Object.entries(grades.counts).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`),
    'Figures',
    ...grades.figures.map((f) => `  ${describeFigure(f)}`),
    'Assertions',
    ...grades.assertions.map((a) => `  ${describeAssertion(a)}`),
    'Gates that need labels (review.json)',
    ...labelled.map((f) => `  ${describeFigure(f)}`),
  ].join('\n');
}
