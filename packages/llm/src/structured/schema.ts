// The JSON Schema the ladder sends (S§5.7), exported from the zod schema by zod 4's own exporter.
// For a strict mode it is adapted (objects closed, `oneOf` read as `anyOf`, value constraints left
// out and kept as a hint) or refused with a reason before any call, never weakened in silence:
// every keyword left out is reported. Nothing in it is relied on: the reply is validated by zod.
import { z } from 'zod';
import type { JsonObject, JsonValue } from '../seam/seam.ts';
import { clip } from './describe.ts';

/** A keyword a strict schema left out (or `oneOf` read as `anyOf`), at a JSON pointer. */
export interface RelaxedKeyword {
  readonly path: string;
  readonly keyword: string;
}

export interface SentSchema {
  readonly schema: JsonObject;
  /** The property the caller's non-object root was wrapped in, for rungs that need an object. */
  readonly wrapKey: 'items' | 'value' | null;
  /** The caller's schema has an array at its root. */
  readonly rootIsArray: boolean;
  /**
   * Prose may stand before the value in a text answer (extract.ts): the root is an object, or an
   * array of objects. A scalar, an enum or an array of scalars is read with no preamble.
   */
  readonly preamble: boolean;
  readonly relaxed: readonly RelaxedKeyword[];
}

export type SchemaExport =
  | { readonly ok: true; readonly sent: SentSchema }
  | { readonly ok: false; readonly reason: string };

/** Kept as they are in a strict schema. */
const KEEP = new Set(['type', 'enum', 'const', 'description', 'title']);
/** Value constraints zod checks afterwards: left out of a strict schema, reported, hinted. */
const RELAX = new Set([
  'pattern',
  'format',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'default',
  'examples',
]);
const MAX_DEPTH = 64;
const MAX_HINT = 300;

class Refused extends Error {}

type Mutable = Record<string, JsonValue>;
const isObject = (v: unknown): v is JsonObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** zod's bounds of a safe integer, which say nothing worth a hint. */
const safeBound = (key: string, v: JsonValue) =>
  (key === 'minimum' && v === -Number.MAX_SAFE_INTEGER) ||
  (key === 'maximum' && v === Number.MAX_SAFE_INTEGER);

function strictNode(node: JsonValue, path: string, relaxed: RelaxedKeyword[], depth: number) {
  if (depth > MAX_DEPTH) throw new Refused(`the schema nests deeper than ${MAX_DEPTH} at ${path}`);
  if (!isObject(node)) throw new Refused(`${path} is not a schema object`);
  const out: Mutable = {};
  const hints: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (KEEP.has(key)) {
      out[key] = value;
    } else if (RELAX.has(key)) {
      relaxed.push({ path, keyword: key });
      if (!safeBound(key, value)) hints.push(`${key} ${JSON.stringify(value)}`);
    } else if (key === 'properties' && isObject(value)) {
      const props: Mutable = {};
      for (const [name, sub] of Object.entries(value)) {
        props[name] = strictNode(sub, `${path}/properties/${name}`, relaxed, depth + 1);
      }
      out.properties = props;
    } else if (key === 'required') {
      out.required = value;
    } else if (key === 'additionalProperties') {
      if (value !== false) {
        throw new Refused(
          `${path} is an open object (additionalProperties): strict modes need it closed`,
        );
      }
    } else if (key === 'items' && isObject(value)) {
      out.items = strictNode(value, `${path}/items`, relaxed, depth + 1);
    } else if ((key === 'anyOf' || key === 'oneOf') && Array.isArray(value)) {
      if (key === 'oneOf') relaxed.push({ path, keyword: 'oneOf' });
      out.anyOf = value.map((v, i) => strictNode(v, `${path}/${key}/${i}`, relaxed, depth + 1));
    } else if (!(key === '$schema' && depth === 0)) {
      throw new Refused(`${path} uses ${key}, which a strict mode cannot carry`);
    }
  }
  const type = out.type;
  const isObj = type === 'object' || (Array.isArray(type) && type.includes('object'));
  if (isObj || out.properties !== undefined) {
    const props = isObject(out.properties) ? Object.keys(out.properties) : [];
    const required = Array.isArray(out.required) ? out.required : [];
    const optional = props.find((p) => !required.includes(p));
    if (optional !== undefined) {
      throw new Refused(
        `property "${optional}" at ${path} is optional: strict modes need every property required (make it nullable)`,
      );
    }
    out.additionalProperties = false;
  }
  if (!['type', 'anyOf', 'enum', 'const'].some((k) => k in out)) {
    throw new Refused(`${path} has no type: strict modes need one`);
  }
  if (hints.length > 0) {
    // The caller's description is never cut; the hint is bounded on its own.
    const hint = clip(`(also: ${hints.join(', ')})`, MAX_HINT);
    out.description = typeof out.description === 'string' ? `${out.description} ${hint}` : hint;
  }
  return out as JsonObject;
}

/**
 * A property named `__proto__` anywhere: it cannot be carried through the plain objects the
 * schema is rebuilt in (an assignment would set a prototype, not a property), so it is refused.
 */
function protoProperty(node: unknown): string | null {
  const stack: [unknown, string][] = [[node, '#']];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [v, path] = next;
    if (Array.isArray(v)) {
      for (const [i, x] of v.entries()) stack.push([x, `${path}/${i}`]);
    } else if (isObject(v)) {
      const props = v.properties;
      const required = v.required;
      if (
        (isObject(props) && Object.hasOwn(props, '__proto__')) ||
        (Array.isArray(required) && required.includes('__proto__'))
      ) {
        return path;
      }
      for (const [k, x] of Object.entries(v)) stack.push([x, `${path}/${k}`]);
    }
  }
  return null;
}

/** The schema with each `$ref: "#"` (the root, in a recursive schema) pointed at `to`. */
function rerootRefs(node: JsonValue, to: string): JsonValue {
  if (Array.isArray(node)) return node.map((n) => rerootRefs(n, to));
  if (!isObject(node)) return node;
  const out: Mutable = {};
  for (const [k, v] of Object.entries(node)) {
    out[k] = k === '$ref' && v === '#' ? to : rerootRefs(v, to);
  }
  return out;
}

function wrap(schema: JsonObject, key: 'items' | 'value'): JsonObject {
  const { $defs, ...inner } = schema;
  const to = `#/properties/${key}`;
  return {
    type: 'object',
    properties: { [key]: rerootRefs(inner, to) },
    required: [key],
    additionalProperties: false,
    ...($defs === undefined ? {} : { $defs: rerootRefs($defs, to) }),
  };
}

/**
 * The schema to send. `strict`: in a strict mode's form, or refused. `wrap`: a root that is not an
 * object goes under `items` (an array) or `value` (anything else), for rungs that need an object
 * (a strict mode, json_object, a tool's arguments). The schema is read as zod's input, the shape
 * the model must write; the value returned is zod's output.
 */
export function exportSchema(
  schema: z.ZodType,
  options: { readonly strict: boolean; readonly wrap: boolean },
): SchemaExport {
  let exported: JsonObject;
  try {
    exported = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'throw' }) as JsonObject;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, reason: `the schema cannot be written as JSON Schema: ${message}` };
  }
  const proto = protoProperty(exported);
  if (proto !== null) return { ok: false, reason: `${proto} has a property named __proto__` };
  const relaxed: RelaxedKeyword[] = [];
  let body: JsonObject;
  if (options.strict) {
    try {
      body = strictNode(exported, '#', relaxed, 0);
    } catch (e) {
      if (e instanceof Refused) return { ok: false, reason: e.message };
      throw e;
    }
  } else {
    const { $schema: _, ...rest } = exported;
    body = rest;
  }
  const rootIsArray = body.type === 'array';
  const preamble = objectValued(body) || (rootIsArray && objectValued(body.items));
  const wrapKey = options.wrap && body.type !== 'object' ? (rootIsArray ? 'items' : 'value') : null;
  return {
    ok: true,
    sent: {
      schema: wrapKey === null ? body : wrap(body, wrapKey),
      wrapKey,
      rootIsArray,
      preamble,
      relaxed,
    },
  };
}

/** Whether every value of a schema node is an object: `type: object`, or a union of such. */
function objectValued(node: JsonValue | undefined): boolean {
  if (!isObject(node)) return false;
  if (node.type === 'object') return true;
  const branches = node.anyOf ?? node.oneOf;
  return Array.isArray(branches) && branches.length > 0 && branches.every(objectValued);
}

/**
 * The caller's value out of what a reply held (rule B, the same on every rung). Where the root is
 * not an object the ladder asks for `{"items": […]}` (array root) or `{"value": …}` (any other),
 * and takes back exactly that wrapper (an object whose only key is the wrapper key) or the bare
 * root value. An object with any other key, or with another key beside the wrapper key, is not
 * unwrapped: it is validated as it stands. Where the root can itself be such an object (a nullable
 * object, a union with an object, unknown) and no strict mode enforced the wrapper, the ladder
 * validates the reply both ways (structured.ts).
 */
export function unwrap(value: unknown, sent: Pick<SentSchema, 'wrapKey'>): unknown {
  if (sent.wrapKey === null || !isObject(value)) return value;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === sent.wrapKey ? value[sent.wrapKey] : value;
}
