// The text extractor (S§5.7, the text rung, and every rung whose answer arrives as text): one JSON
// value out of free text, bare or fenced, with prose around it; the first complete top-level object
// or array. It only scans and calls JSON.parse, never evaluates anything, and is bounded in input
// size, nesting depth and the number of places it tries.
export const EXTRACT_LIMITS = {
  /** Longer text is refused unread. */
  maxChars: 262_144,
  /** Deeper nesting is refused (`[[1]]` is 2 deep). */
  maxDepth: 64,
  /** Openers (`{`, `[`) tried before giving up. */
  maxCandidates: 64,
} as const;

export type Extracted =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: 'empty' | 'too_large' | 'too_deep' | 'not_found' };

export type Scan = { readonly end: number } | { readonly fail: 'cut' | 'too_deep' | 'mismatch' };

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
      if (closers.pop() !== ch) return { fail: 'mismatch' };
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

export function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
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

type Found = Extracted | { readonly ok: false; readonly reason: 'none' };

/**
 * The first complete object or array in `text` that parses, trying at most maxCandidates openers.
 * A balanced span that does not parse, or nests too deep, is passed over whole: nothing inside a
 * broken value is taken for the answer.
 */
function firstValue(text: string): Found {
  const opener = /[{[]/g;
  let deep = false;
  for (let tried = 0; tried < EXTRACT_LIMITS.maxCandidates; tried++) {
    const m = opener.exec(text);
    if (m === null) break;
    let scan = scanContainer(text, m.index, EXTRACT_LIMITS.maxDepth);
    if ('fail' in scan && scan.fail === 'too_deep') {
      deep = true;
      scan = scanContainer(text, m.index, Number.POSITIVE_INFINITY);
      if ('fail' in scan) break;
      opener.lastIndex = scan.end;
      continue;
    }
    if ('end' in scan) {
      const parsed = parseJson(text.slice(m.index, scan.end));
      if (parsed.ok) return parsed;
      opener.lastIndex = scan.end;
    } else {
      opener.lastIndex = m.index + 1;
    }
  }
  return { ok: false, reason: deep ? 'too_deep' : 'none' };
}

/**
 * The body of the first fenced block whose fence opens a line (a fence inside a JSON string cannot:
 * a JSON string holds no raw newline). Found with indexOf, a few fences at most, never a regex
 * that could backtrack over a long line.
 */
function fencedBody(text: string): string | undefined {
  let from = 0;
  for (let n = 0; n < 8; n++) {
    const at = text.indexOf('```', from);
    if (at === -1) return undefined;
    const lineStart = text.lastIndexOf('\n', at - 1) + 1;
    if (text.slice(lineStart, at).trim() === '') {
      const close = text.indexOf('```', at + 3);
      if (close === -1) return undefined;
      const newline = text.indexOf('\n', at + 3);
      return text.slice(newline !== -1 && newline < close ? newline + 1 : at + 3, close);
    }
    from = at + 3;
  }
  return undefined;
}

export function extractJson(text: string): Extracted {
  if (text.length > EXTRACT_LIMITS.maxChars) return { ok: false, reason: 'too_large' };
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, reason: 'empty' };
  let deep = false;
  const first = trimmed[0];
  if (first === '{' || first === '[') {
    const scan = scanContainer(trimmed, 0, EXTRACT_LIMITS.maxDepth);
    if ('end' in scan && scan.end === trimmed.length) {
      const parsed = parseJson(trimmed);
      if (parsed.ok) return parsed;
    }
    if ('fail' in scan && scan.fail === 'too_deep') deep = true;
  } else {
    const parsed = parseJson(trimmed);
    if (parsed.ok) return parsed;
  }
  const fenced = fencedBody(text);
  if (fenced !== undefined) {
    const found = firstValue(fenced);
    if (found.ok) return found;
  }
  const found = firstValue(text);
  if (found.ok) return found;
  return { ok: false, reason: deep || found.reason === 'too_deep' ? 'too_deep' : 'not_found' };
}
