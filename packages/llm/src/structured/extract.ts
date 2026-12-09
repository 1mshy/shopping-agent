// The text extractor (S§5.7, the text rung, and every rung whose answer arrives as text): the one
// JSON value in free text, bare or fenced, with prose around it. What it returns is what the model
// answered, or nothing:
// - the whole text, when it is one JSON value, is the answer;
// - otherwise every complete top-level object or array is found; exactly one, or several that are
//   all alike (keys in any order), is the answer; several that differ are `ambiguous`, never "the
//   first";
// - nothing inside a candidate that failed is ever a candidate: after an unclosed one the search
//   ends (the rest of the text is inside it), after a mis-closed or unparseable one it resumes
//   past the whole span scanned;
// - an integer literal a double cannot hold exactly (beyond 2^53) makes the value invalid
//   (`inexact_number`): ask for ids and amounts as strings.
// It only scans and calls JSON.parse, never evaluates anything, and is bounded in input size,
// nesting depth and the number of places it tries (past that bound it is `ambiguous`).
export const EXTRACT_LIMITS = {
  /** Longer text is refused unread. */
  maxChars: 262_144,
  /** Deeper nesting is refused (`[[1]]` is 2 deep). */
  maxDepth: 64,
  /** Openers (`{`, `[`) tried; a text with more is ambiguous. */
  maxCandidates: 64,
} as const;

export type ExtractFailure =
  | 'empty'
  | 'too_large'
  | 'too_deep'
  | 'not_found'
  | 'ambiguous'
  | 'inexact_number';

export type Extracted =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: ExtractFailure };

export type Scan =
  | { readonly end: number }
  | { readonly fail: 'cut' | 'too_deep' }
  | { readonly fail: 'mismatch'; readonly at: number };

/**
 * Scans the object or array opening at `start` to just past its matching close, reading strings
 * and their escapes so a bracket inside one is not counted.
 */
export function scanContainer(text: string, start: number, maxDepth: number): Scan {
  const closers: string[] = [];
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      closers.push(ch === '{' ? '}' : ']');
      if (closers.length > maxDepth) return { fail: 'too_deep' };
    } else if (ch === '}' || ch === ']') {
      if (closers.pop() !== ch) return { fail: 'mismatch', at: i };
      if (closers.length === 0) return { end: i + 1 };
    }
  }
  return { fail: 'cut' };
}

/** Just past the string opening at `start`, or -1 when it is not closed. */
export function scanString(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (ch === '"') return i + 1;
  }
  return -1;
}

const isDigit = (ch: string | undefined) => ch !== undefined && ch >= '0' && ch <= '9';
const NUMBER_CHAR = /[0-9.eE+-]/;

/**
 * Whether every integer literal in the JSON text (outside strings) is one a double holds exactly.
 * A fraction or an exponent is read as the approximate number it is.
 */
export function numbersExact(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const end = scanString(text, i);
      if (end === -1) return true;
      i = end - 1;
    } else if (ch === '-' || isDigit(ch)) {
      let j = i + 1;
      while (j < text.length && NUMBER_CHAR.test(text[j] ?? '')) j++;
      const token = text.slice(i, j);
      if (/^-?[0-9]+$/.test(token) && !Number.isSafeInteger(Number(token))) return false;
      i = j - 1;
    }
  }
  return true;
}

export type Parsed = { ok: true; value: unknown; exact: boolean } | { ok: false };

export function parseJson(text: string): Parsed {
  try {
    return { ok: true, value: JSON.parse(text), exact: numbersExact(text) };
  } catch {
    return { ok: false };
  }
}

/** Whether a parsed value nests no deeper than `max`, checked without recursion. */
export function depthWithin(value: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [v, d] = next;
    if (typeof v !== 'object' || v === null) continue;
    if (d + 1 > max) return false;
    for (const child of Object.values(v)) stack.push([child, d + 1]);
  }
  return true;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** JSON with object keys sorted, so two values compare alike whatever their key order. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isRecord(v)) {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

export interface Found {
  readonly value: unknown;
  readonly exact: boolean;
}

export interface Walk {
  /** The complete top-level values that parse, in order. */
  readonly values: readonly Found[];
  /** Where an unclosed top-level value opens (the search ended there), if one does. */
  readonly cutAt: number | null;
  /** A candidate nested deeper than the bound. */
  readonly deep: boolean;
  /** More openers than the bound on places tried. */
  readonly overflow: boolean;
}

/** Every complete top-level object or array in `text`, under the rules above. */
export function topLevel(text: string): Walk {
  const opener = /[{[]/g;
  const values: Found[] = [];
  let deep = false;
  for (let tried = 0; ; tried++) {
    const m = opener.exec(text);
    if (m === null) return { values, cutAt: null, deep, overflow: false };
    if (tried >= EXTRACT_LIMITS.maxCandidates) return { values, cutAt: null, deep, overflow: true };
    let scan = scanContainer(text, m.index, EXTRACT_LIMITS.maxDepth);
    const tooDeep = 'fail' in scan && scan.fail === 'too_deep';
    if (tooDeep) {
      deep = true;
      scan = scanContainer(text, m.index, Number.POSITIVE_INFINITY);
    }
    if ('end' in scan) {
      if (!tooDeep) {
        const parsed = parseJson(text.slice(m.index, scan.end));
        if (parsed.ok) values.push({ value: parsed.value, exact: parsed.exact });
      }
      opener.lastIndex = scan.end;
    } else if (scan.fail === 'mismatch') {
      opener.lastIndex = scan.at + 1;
    } else {
      return { values, cutAt: m.index, deep, overflow: false };
    }
  }
}

/** The one answer among the values found, or why there is none. */
export function single(values: readonly Found[]): Extracted | null {
  const [first] = values;
  if (first === undefined) return null;
  const key = canonical(first.value);
  if (values.some((v) => canonical(v.value) !== key)) return { ok: false, reason: 'ambiguous' };
  if (values.some((v) => !v.exact)) return { ok: false, reason: 'inexact_number' };
  return { ok: true, value: first.value };
}

export function extractJson(text: string): Extracted {
  if (text.length > EXTRACT_LIMITS.maxChars) return { ok: false, reason: 'too_large' };
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, reason: 'empty' };
  const first = trimmed[0];
  if (first !== '{' && first !== '[') {
    const parsed = parseJson(trimmed);
    if (parsed.ok) return parsed.exact ? parsed : { ok: false, reason: 'inexact_number' };
  } else {
    const scan = scanContainer(trimmed, 0, EXTRACT_LIMITS.maxDepth);
    if ('end' in scan && scan.end === trimmed.length) {
      const parsed = parseJson(trimmed);
      if (parsed.ok) return parsed.exact ? parsed : { ok: false, reason: 'inexact_number' };
    }
  }
  const walk = topLevel(text);
  if (walk.overflow) return { ok: false, reason: 'ambiguous' };
  return single(walk.values) ?? { ok: false, reason: walk.deep ? 'too_deep' : 'not_found' };
}
