// What a drill claims, one check a clause: how many things were looked at (n), of what, and what
// broke the claim. A check with nothing to look at holds nothing: it is `not_measured`, never a
// pass, and no gate passes with one (README.md, "What is never a gate result").

export interface Check {
  readonly name: string;
  readonly n: number;
  /** What n counts. */
  readonly of: string;
  readonly violations: readonly string[];
  readonly note?: string;
  /** The least n that shows it (1 when absent): fewer is not measured. */
  readonly needs?: number;
}

export type Verdict = 'pass' | 'fail' | 'not_measured';

export const verdictOf = (c: Check): Verdict =>
  c.violations.length > 0 ? 'fail' : c.n >= (c.needs ?? 1) ? 'pass' : 'not_measured';

/** The gate's: a failure decides, then anything not measured; no check at all is not measured. */
export function gateOf(checks: readonly Check[]): Verdict {
  const verdicts = checks.map(verdictOf);
  if (verdicts.includes('fail')) return 'fail';
  return verdicts.length === 0 || verdicts.includes('not_measured') ? 'not_measured' : 'pass';
}

const WORDS: Record<Verdict, string> = {
  pass: 'pass',
  fail: 'FAIL',
  not_measured: 'not measured',
};

export const verdictText = (v: Verdict): string => WORDS[v];

export function checkLines(checks: readonly Check[]): string[] {
  return checks.flatMap((c) => [
    `  ${c.name}: ${verdictText(verdictOf(c))} (n = ${c.n} ${c.of})${c.note === undefined ? '' : ` [${c.note}]`}`,
    ...c.violations.map((v) => `    - ${v}`),
  ]);
}

/** A check over items, each with what broke it, or null. */
export function check(
  name: string,
  of: string,
  items: readonly { readonly where: string; readonly broke: string | null }[],
  note?: string,
): Check {
  return {
    name,
    of,
    n: items.length,
    violations: items.flatMap(({ where, broke }) => (broke === null ? [] : [`${where}: ${broke}`])),
    ...(note === undefined ? {} : { note }),
  };
}
