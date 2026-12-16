// The text extractor (S§5.7): the text and json_object rungs, and a native structured-output text
// part. There is no scanning for candidates: no value is ever taken from inside or beside another,
// and nothing is "first". Let T be the reply's text, trimmed. It is read by the first of these
// that applies, and by nothing else; in each, nothing but whitespace follows the value:
// 1. T as a whole is one JSON value.
// 2. T holds exactly one fenced code block, opened by a line starting with three or more
//    backticks or tildes and closed by a line holding the same marker alone, which ends T. With a
//    preamble allowed, the prose before the fence holds no bracket (`{ [ ] }`) but inert groups;
//    without, nothing but the fence stands in T.
// 3. With a preamble allowed only: T holds no fence line, and the span from its first `{` or `[`
//    to the end of T is one JSON value, the prose before it holding no bracket but inert groups.
// Anything else is a miss: `not_json` when T holds no bracket, otherwise `ambiguous`. An echoed
// example beside the answer is a miss too: that costs the one repair, the price of the rule.
// A preamble is allowed only for a root that is an object or an array of objects (the ladder
// decides, `SentSchema.preamble`): a scalar, an enum or an array of scalars can be answered in
// prose without a bracket, so beside prose nothing bracketed can be trusted. An inert group
// (rule R) is `[`, 1 to 40 characters on one line holding at least one letter and none of
// `[ ] { } " ' : ,`, then `]`, its content not `true`, `false`, `null`, `none` or `nan` in any
// case: a title (`Cable [2m]`), a markdown link, a checked box. A group that parses as JSON (an
// exponent-form number such as `[1e5]`) is never inert. Curly braces in prose are never inert.
// The limit that remains: a reply that gives its verdict in prose and then ends with a JSON draft
// or example cannot be told from an answer. The instruction asks for the JSON value alone, and a
// prompt must not invite prose.
// "One JSON value" is a span JSON.parse accepts, within the size and depth bounds, in which no
// numeric literal has more than 15 significant digits (a double holds 15 exactly; ask for ids and
// amounts as strings), is an integer beyond 2^53 - 1 however written (`1e20`, or 15 digits and
// zeros: a double past 2^53 is no longer the integer written), overflows or underflows, and no
// object gives a key twice.
//
// Nothing here recurses over model-written structure: the depth checks (`depthWithin`,
// `textDepthWithin`), `literalProblem` and `canonical` are loops over an explicit stack or the
// text, so no reply, however deep, wide or long, can exhaust the call stack. Nothing here is
// super-linear in the text either: each regular expression matches one character, is anchored, or
// is bounded (a group of at most 40), and the significant digits are counted by an index scan
// (test/structured/timing.test.ts reads inputs at the size bound in milliseconds).
export const EXTRACT_LIMITS = {
  /** Longer text is refused unread. */
  maxChars: 262_144,
  /** Deeper nesting is refused (`[[1]]` is 2 deep). */
  maxDepth: 64,
} as const;

export type ExtractFailure =
  | 'empty'
  | 'too_large'
  | 'too_deep'
  | 'not_json'
  | 'ambiguous'
  | 'inexact_number'
  | 'duplicate_key';

export type Extracted =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: ExtractFailure };

const BRACKET = /[{}[\]]/;
const MAX_SIGNIFICANT = 15;
/** The smallest normal double: a non-zero literal below it underflows. */
const MIN_NORMAL = 2.2250738585072014e-308;
/** A fence line: three or more backticks or tildes, after spaces or tabs; the marker is group 1. */
export const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})/;
/** Rule R: a square-bracket group of 1 to 40 characters on one line, with no JSON character. */
const GROUP = /\[([^[\]{}"':,\r\n]{1,40})\]/g;
const LETTER = /\p{L}/u;
const LITERAL_WORD = /^(?:true|false|null|none|nan)$/i;

/**
 * Whether a group's content may start a JSON number (after JSON whitespace). A group with a letter
 * and none of `[ ] { } " ' : ,` parses as JSON only as a number in exponent form (`[1e5]`) or as
 * `true`, `false` or `null` (which LITERAL_WORD already keeps), so only such a group is parsed: the
 * parse of every other one throws, and on 87,000 groups those throws took 300 ms.
 */
const NUMBER_START = /^[ \t]*-?[0-9]/;

/** Whether a bracket group parses as JSON (`[1e5]`, `[0e0]`): then it is never inert. */
function parses(group: string): boolean {
  try {
    JSON.parse(group);
    return true;
  } catch {
    return false;
  }
}

/** The text with each inert group (rule R) blanked out, the same length. */
function maskInert(text: string): string {
  return text.replace(GROUP, (group, inner: string) =>
    LETTER.test(inner) &&
    !LITERAL_WORD.test(inner.trim()) &&
    !(NUMBER_START.test(inner) && parses(group))
      ? ' '.repeat(group.length)
      : group,
  );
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

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

/**
 * The significant digits of a number token (NUMBER): the digits of its mantissa, zeros at either
 * end not counted. An index scan, linear in the token: a regular expression such as `/0+$/` is
 * retried from every zero of a run that does not end the text, quadratic (`1` + 250,000 zeros +
 * `1` took 31 s).
 */
function significantDigits(token: string): number {
  let end = token.length;
  for (let i = 0; i < token.length; i++) {
    if (token[i] === 'e' || token[i] === 'E') {
      end = i;
      break;
    }
  }
  let start = token[0] === '-' ? 1 : 0;
  const zero = (i: number) => token[i] === '0' || token[i] === '.';
  while (start < end && zero(start)) start++;
  while (end > start && zero(end - 1)) end--;
  let digits = 0;
  for (let i = start; i < end; i++) if (token[i] !== '.') digits++;
  return digits;
}

/**
 * At most 15 significant digits (zeros at either end of the digits not counted), finite, at most
 * 2^53 - 1 in magnitude (every double beyond it is an integer, and from 2^53 on not every integer
 * is a double: `12345678901234500000` reads as 12345678901234499584), and, if not zero, not below
 * the normal range (an underflow would read as 0 or lose digits).
 */
function exactNumber(token: string): boolean {
  const digits = significantDigits(token);
  const n = Math.abs(Number(token));
  return (
    digits <= MAX_SIGNIFICANT &&
    Number.isFinite(n) &&
    n <= Number.MAX_SAFE_INTEGER &&
    (digits === 0 || n >= MIN_NORMAL)
  );
}

/** In JSON text that parsed: a number rule C refuses, or an object giving a key twice. */
export function literalProblem(json: string): 'inexact_number' | 'duplicate_key' | null {
  const objects: (Set<string> | null)[] = [];
  let atKey = false;
  for (let i = 0; i < json.length; i++) {
    const ch = json[i] ?? '';
    if (ch === '"') {
      const end = scanString(json, i);
      const keys = objects.at(-1);
      if (atKey && keys) {
        const key = JSON.parse(json.slice(i, end)) as string;
        if (keys.has(key)) return 'duplicate_key';
        keys.add(key);
      }
      atKey = false;
      i = end - 1;
    } else if (ch === '{' || ch === '[') {
      objects.push(ch === '{' ? new Set() : null);
      atKey = ch === '{';
    } else if (ch === '}' || ch === ']') {
      objects.pop();
    } else if (ch === ',') {
      atKey = objects.at(-1) instanceof Set;
    } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      NUMBER.lastIndex = i;
      const token = NUMBER.exec(json)?.[0] ?? ch;
      if (!exactNumber(token)) return 'inexact_number';
      i += token.length - 1;
    }
  }
  return null;
}

/**
 * Whether JSON text nests no deeper than `max` (`[[1]]` is 2 deep), read as text, without parsing
 * or recursion: for text no recursive walk may touch until it is known to be shallow enough.
 * Strings are skipped, so a bracket inside one does not count.
 */
export function textDepthWithin(json: string, max: number): boolean {
  let depth = 0;
  for (let i = 0; i < json.length; i++) {
    const ch = json[i];
    if (ch === '"') {
      const end = scanString(json, i);
      if (end === -1) return true;
      i = end - 1;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
      if (depth > max) return false;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
    }
  }
  return true;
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

type Emit = { readonly text: string } | { readonly value: unknown };

/**
 * JSON with object keys sorted, so two values compare alike whatever their key order. A loop over
 * an explicit stack, not a recursion: no value, however deep, can exhaust the call stack.
 */
export function canonical(v: unknown): string {
  const out: string[] = [];
  const stack: Emit[] = [{ value: v }];
  for (let task = stack.pop(); task !== undefined; task = stack.pop()) {
    if ('text' in task) {
      out.push(task.text);
      continue;
    }
    const x = task.value;
    const next: Emit[] = [];
    if (Array.isArray(x)) {
      out.push('[');
      x.forEach((element, i) => {
        if (i > 0) next.push({ text: ',' });
        next.push({ value: element });
      });
      next.push({ text: ']' });
    } else if (isRecord(x)) {
      out.push('{');
      Object.keys(x)
        .sort()
        .forEach((k, i) => {
          next.push({ text: `${i > 0 ? ',' : ''}${JSON.stringify(k)}:` });
          next.push({ value: x[k] });
        });
      next.push({ text: '}' });
    } else {
      out.push(JSON.stringify(x) ?? 'null');
    }
    for (let i = next.length - 1; i >= 0; i--) stack.push(next[i] as Emit);
  }
  return out.join('');
}

/** The span as one JSON value; null when JSON.parse refuses it. */
export function readOne(span: string): Extracted | null {
  let value: unknown;
  try {
    value = JSON.parse(span);
  } catch {
    return null;
  }
  if (!depthWithin(value, EXTRACT_LIMITS.maxDepth)) return { ok: false, reason: 'too_deep' };
  const problem = literalProblem(span);
  return problem === null ? { ok: true, value } : { ok: false, reason: problem };
}

export interface ReadOptions {
  /** Prose may stand before the value (rules 2 and 3): only for an object root or an array of objects. */
  readonly preamble: boolean;
}

export function extractJson(text: string, options: ReadOptions = { preamble: true }): Extracted {
  if (text.length > EXTRACT_LIMITS.maxChars) return { ok: false, reason: 'too_large' };
  const t = text.trim();
  if (t === '') return { ok: false, reason: 'empty' };
  const whole = readOne(t);
  if (whole !== null) return whole;
  const miss: Extracted = { ok: false, reason: BRACKET.test(t) ? 'ambiguous' : 'not_json' };
  const masked = options.preamble ? maskInert(t) : t;
  const lines = t.split('\n');
  const fences = lines.flatMap((line, i) => (FENCE_LINE.test(line) ? [i] : []));
  if (fences.length > 0) {
    const [open, close] = fences;
    if (fences.length !== 2 || open === undefined || close !== lines.length - 1) return miss;
    const marker = FENCE_LINE.exec(lines[open] ?? '')?.[1];
    if (lines[close]?.trim() !== marker) return miss;
    const before = masked
      .split('\n')
      .slice(0, open + 1)
      .join('\n');
    if (!options.preamble && open !== 0) return miss;
    if (BRACKET.test(before)) return miss;
    return (
      readOne(
        lines
          .slice(open + 1, close)
          .join('\n')
          .trim(),
      ) ?? miss
    );
  }
  if (!options.preamble) return miss;
  // The span runs to the end of T, so anything after the value leaves it no JSON value.
  const first = masked.search(/[{[]/);
  if (first === -1 || BRACKET.test(masked.slice(0, first))) return miss;
  return readOne(t.slice(first)) ?? miss;
}
