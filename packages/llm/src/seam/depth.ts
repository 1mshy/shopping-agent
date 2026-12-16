// The depth bound on model-written values (S§5.7). Nothing above the wire adapters holds a value
// the model wrote nested deeper than MODEL_VALUE_MAX_DEPTH: a tool call whose arguments nest deeper
// is kept unparsed (its text only), and an opaque block nested deeper fails the reply as
// `invalid_response`. Depth is decided here without recursion, before anything recursive (zod,
// JSON.stringify, a recorder's walk) can see the value: text by a linear scan that skips strings,
// a parsed value by a walk over an explicit stack.

/**
 * The deepest a model-written value may nest (`[[1]]` is 2 deep; a scalar 0). The structured-output
 * ladder's own bound (`EXTRACT_LIMITS.maxDepth`) is this number, so an answer the adapter parses the
 * ladder can read; it leaves room under the run recorder's 128 (`PAYLOAD_MAX_DEPTH`), where a model
 * call's payload holds tool arguments about 6 levels down.
 */
export const MODEL_VALUE_MAX_DEPTH = 64;

/** Just past the string opening at `start`, or -1 when it is not closed. */
export function scanString(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (ch === '"') return i + 1;
  }
  return -1;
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

type Emit = { readonly text: string } | { readonly value: unknown };

/**
 * A parsed JSON value as JSON text, the text JSON.stringify gives (keys in their own order), by a
 * loop over an explicit stack: no value, however deep, can exhaust the call stack.
 */
export function jsonText(v: unknown): string {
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
    } else if (typeof x === 'object' && x !== null) {
      out.push('{');
      const record = x as Record<string, unknown>;
      Object.keys(record).forEach((k, i) => {
        next.push({ text: `${i > 0 ? ',' : ''}${JSON.stringify(k)}:` });
        next.push({ value: record[k] });
      });
      next.push({ text: '}' });
    } else {
      out.push(JSON.stringify(x) ?? 'null');
    }
    for (let i = next.length - 1; i >= 0; i--) stack.push(next[i] as Emit);
  }
  return out.join('');
}
