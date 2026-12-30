// The node model the JSON-LD and microdata readers share: schema.org nodes as null-prototype
// objects (JSON-LD as parsed by json.ts; microdata items converted to the same shape), with the
// few accessors the readers need. Every accessor accepts any value; the only throw is the refusal of
// a page whose read has spent its budget.
//
// Every accessor charges the read's budget (work.ts) for the length of what it looks at, so a value
// that many nodes refer to is paid for each time it is read.
import { JsonNumber, type JsonObject, type JsonValue } from './json.ts';
import { spend } from './work.ts';

export type Node = JsonObject;

export function isNode(value: JsonValue | undefined): value is Node {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof JsonNumber)
  );
}

/**
 * A property's values as a list: absent → [], a list → its items (one level), else [value]. A
 * `cap` cuts the list in silence, so it is only for values that decide no price and no variant.
 */
export function list(
  value: JsonValue | undefined,
  cap: number = Number.POSITIVE_INFINITY,
): JsonValue[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    spend(1 + Math.min(value.length, cap));
    return value.length > cap ? value.slice(0, cap) : value;
  }
  spend(1);
  return [value];
}

export function prop(node: Node, key: string): JsonValue | undefined {
  return Object.hasOwn(node, key) ? node[key] : undefined;
}

/** "https://schema.org/InStock", "schema:InStock", "InStock" → "instock". */
export function term(value: string): string {
  spend(value.length >> 3);
  const trimmed = value.trim();
  const cut = Math.max(
    trimmed.lastIndexOf('/'),
    trimmed.lastIndexOf(':'),
    trimmed.lastIndexOf('#'),
  );
  return trimmed.slice(cut + 1).toLowerCase();
}

/** The node's @type terms, lower case ("product", "productgroup"). */
export function typesOf(node: Node): string[] {
  const out: string[] = [];
  for (const t of list(prop(node, '@type') ?? prop(node, 'type'))) {
    if (typeof t === 'string' && t.trim() !== '') out.push(term(t));
  }
  return out;
}

export function hasType(node: Node, ...names: string[]): boolean {
  const types = typesOf(node);
  return names.some((n) => types.includes(n));
}

export const PRODUCT_TYPES = ['product', 'productgroup', 'individualproduct', 'someproducts'];
export const OFFER_TYPES = ['offer', 'aggregateoffer'];

/** A scalar property as trimmed text: a string or a JSON number's digits. Null otherwise. */
export function scalar(value: JsonValue | undefined): string | null {
  if (typeof value === 'string') {
    spend(1 + (value.length >> 4));
    const t = value.trim();
    return t === '' ? null : t;
  }
  if (value instanceof JsonNumber) return value.text;
  return null;
}

/** The distinct scalar texts of a property (one level of list). */
export function scalars(value: JsonValue | undefined): string[] {
  const out = new Set<string>();
  for (const v of list(value)) {
    const s = scalar(v);
    if (s !== null) out.add(s);
  }
  return [...out];
}

/** One text for the property, or null when it has none or several distinct ones. */
export function single(value: JsonValue | undefined): string | null {
  const all = scalars(value);
  return all.length === 1 ? (all[0] as string) : null;
}

/** A name-bearing value (a Brand, an Organization) or a plain string, as one text. */
export function nameOf(value: JsonValue | undefined): string | null {
  const names = new Set<string>();
  for (const v of list(value)) {
    const s = isNode(v) ? single(prop(v, 'name')) : scalar(v);
    if (s !== null) names.add(s);
  }
  return names.size === 1 ? ([...names][0] as string) : null;
}

const ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&lt;': '<',
  '&gt;': '>',
  '&nbsp;': ' ',
};

/**
 * Text for display fields (title, brand): HTML entities some stores leave inside their JSON-LD
 * strings are decoded, runs of white space collapsed. Never used for a figure.
 */
export function cleanText(value: string | null, max: number): string | null {
  if (value === null) return null;
  // Of a long text only as much is cleaned as the display needs. A piece may end inside an entity,
  // so it is enough only when more than an entity's length is left beyond `max`.
  for (let size = max * 8; ; size *= 4) {
    const piece = value.slice(0, size);
    spend(1 + (piece.length >> 2));
    const decoded = piece.replace(/&(?:amp|quot|#39|apos|lt|gt|nbsp);/g, (e) => ENTITIES[e] ?? e);
    const t = decoded.replace(/\s+/g, ' ').trim();
    if (size < value.length && t.length < max + 8) continue;
    if (t === '') return null;
    return t.length > max ? t.slice(0, max) : t;
  }
}

/** An identifier as read, trimmed; null when absent, ambiguous or longer than 256 characters. */
export function identifier(value: string | null): string | null {
  if (value === null) return null;
  const t = value.trim();
  return t === '' || t.length > 256 ? null : t;
}

/**
 * The @id index of a set of JSON-LD trees: every node that defines an @id (has more than the @id),
 * first definition kept, and every node that only names another. Walked once, without recursion;
 * the number of values is the parser's bound (jsonld.ts).
 */
export class IdIndex {
  private readonly byId = new Map<string, Node>();
  private readonly references = new Set<Node>();

  constructor(roots: readonly JsonValue[]) {
    const stack: JsonValue[] = [...roots];
    while (stack.length > 0) {
      const v = stack.pop() as JsonValue;
      if (Array.isArray(v)) {
        for (const x of v) stack.push(x);
      } else if (isNode(v)) {
        const id = scalar(prop(v, '@id'));
        const keys = Object.keys(v);
        if (isReference(keys)) this.references.add(v);
        else if (id !== null && !this.byId.has(id)) this.byId.set(id, v);
        for (const key of keys) {
          const x = v[key];
          if (x !== null && typeof x === 'object') stack.push(x as JsonValue);
        }
      }
    }
  }

  /** A reference ({"@id": …} alone) becomes the node it names; anything else is returned as is. */
  deref(value: JsonValue | undefined): JsonValue | undefined {
    if (!isNode(value) || !this.references.has(value)) return value;
    const id = scalar(prop(value, '@id'));
    return (id !== null ? this.byId.get(id) : undefined) ?? value;
  }

  /** The distinct nodes among a property's values, references followed. */
  nodes(value: JsonValue | undefined): Node[] {
    const out = new Set<Node>();
    for (const v of list(value)) {
      const d = this.deref(v);
      if (isNode(d)) out.add(d);
    }
    return [...out];
  }
}

/** A node that only names another: {"@id": "…"} with nothing but @context beside it. */
function isReference(keys: readonly string[]): boolean {
  return keys.includes('@id') && keys.every((k) => k === '@id' || k === '@context');
}
