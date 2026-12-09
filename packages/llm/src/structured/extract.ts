// The text extractor (S§5.7): the text and json_object rungs, and a native structured-output text
// part. There is no scanning for candidates: no value is ever taken from inside or beside another,
// and nothing is "first". Let T be the reply's text, trimmed. It is read by the first of these
// that applies, and by nothing else:
// 1. T as a whole is one JSON value.
// 2. T holds exactly one fenced code block (a fence line opens it and another closes it), no
//    bracket (`{ [ ] }`) anywhere outside that block, and the block's content is one JSON value.
// 3. T holds no fence line, and the span from its first `{` or `[` to its last `}` or `]` is one
//    JSON value, with no bracket in the prose before or after that span.
// Anything else is a miss: `not_json` when T holds no bracket, otherwise `ambiguous`. An echoed
// example beside the answer is a miss too: that costs the one repair, the price of the rule.
// "One JSON value" is a span JSON.parse accepts, within the size and depth bounds, in which no
// numeric literal has more than 15 significant digits (a double holds 15 exactly; ask for ids and
// amounts as strings) or overflows, and no object gives a key twice.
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

const FENCE = '```';
const BRACKET = /[{}[\]]/;
const MAX_SIGNIFICANT = 15;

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

/** At most 15 significant digits (zeros at either end of the digits not counted), and finite. */
function exactNumber(token: string): boolean {
  const digits = (token.replace('-', '').split(/[eE]/)[0] ?? '')
    .replace('.', '')
    .replace(/^0+/, '')
    .replace(/0+$/, '');
  return digits.length <= MAX_SIGNIFICANT && Number.isFinite(Number(token));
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

export function extractJson(text: string): Extracted {
  if (text.length > EXTRACT_LIMITS.maxChars) return { ok: false, reason: 'too_large' };
  const t = text.trim();
  if (t === '') return { ok: false, reason: 'empty' };
  const whole = readOne(t);
  if (whole !== null) return whole;
  const miss: Extracted = { ok: false, reason: BRACKET.test(t) ? 'ambiguous' : 'not_json' };
  const lines = t.split('\n');
  const fences = lines.flatMap((line, i) => (line.trimStart().startsWith(FENCE) ? [i] : []));
  if (fences.length > 0) {
    const [open, close] = fences;
    if (fences.length !== 2 || open === undefined || close === undefined) return miss;
    if (lines[close]?.trim() !== FENCE) return miss;
    const outside = [...lines.slice(0, open + 1), ...lines.slice(close)].join('\n');
    if (BRACKET.test(outside)) return miss;
    return (
      readOne(
        lines
          .slice(open + 1, close)
          .join('\n')
          .trim(),
      ) ?? miss
    );
  }
  const first = t.search(/[{[]/);
  const last = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (first === -1 || last < first) return miss;
  if (BRACKET.test(t.slice(0, first)) || BRACKET.test(t.slice(last + 1))) return miss;
  return readOne(t.slice(first, last + 1)) ?? miss;
}
