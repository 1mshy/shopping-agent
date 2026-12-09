// The JSON Schema sent (S§5.7): zod 4's exporter, adapted for a strict mode or refused, never
// silently weakened; a non-object root wrapped where the rung needs an object.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { exportSchema } from '../../src/index.ts';

const Product = z.object({ brand: z.string(), model: z.string() });

/** The schema recorded in `messages-json-schema` and `json-schema-strict` (evals/wire). */
const RECORDED = {
  type: 'object',
  properties: { brand: { type: 'string' }, model: { type: 'string' } },
  required: ['brand', 'model'],
  additionalProperties: false,
};

/** A value inside a JSON schema, by path. */
function dig(v: unknown, ...path: (string | number)[]): unknown {
  let at = v;
  for (const k of path) at = (at as Record<string | number, unknown> | undefined)?.[k];
  return at;
}

function sent(schema: z.ZodType, strict: boolean, wrap: boolean) {
  const out = exportSchema(schema, { strict, wrap });
  if (!out.ok) throw new Error(`refused: ${out.reason}`);
  return out.sent;
}

function refused(schema: z.ZodType, strict = true, wrap = true): string {
  const out = exportSchema(schema, { strict, wrap });
  if (out.ok) throw new Error('expected a refusal');
  return out.reason;
}

describe('exportSchema, strict', () => {
  it('closes objects and drops $schema: the recorded schema, byte for byte', () => {
    const s = sent(Product, true, true);
    expect(JSON.stringify(s.schema)).toBe(JSON.stringify(RECORDED));
    expect(s.wrapKey).toBeNull();
    expect(s.rootIsArray).toBe(false);
    expect(s.relaxed).toEqual([]);
  });

  it('closes nested objects, in arrays and unions too', () => {
    const schema = z.object({
      a: z.object({ b: z.array(z.object({ c: z.string() })) }),
      u: z.union([z.object({ x: z.number() }), z.null()]),
    });
    const s = sent(schema, true, true).schema;
    expect(dig(s, 'properties', 'a', 'additionalProperties')).toBe(false);
    const item = dig(s, 'properties', 'a', 'properties', 'b', 'items');
    expect(dig(item, 'additionalProperties')).toBe(false);
    expect(dig(s, 'properties', 'u', 'anyOf', 0, 'additionalProperties')).toBe(false);
  });

  it('leaves value constraints out, reports each, and keeps them as a hint', () => {
    const schema = z.object({
      code: z
        .string()
        .min(2)
        .max(8)
        .regex(/^[A-Z]+$/),
      count: z.int().min(1),
      site: z.email(),
      tags: z.array(z.string()).max(3),
    });
    const s = sent(schema, true, true);
    const props = dig(s.schema, 'properties') as Record<string, Record<string, unknown>>;
    for (const p of Object.values(props)) {
      for (const k of ['pattern', 'format', 'minLength', 'maxLength', 'minimum', 'maximum']) {
        expect(p).not.toHaveProperty(k);
      }
      expect(p).not.toHaveProperty('maxItems');
    }
    expect(s.relaxed).toEqual(
      expect.arrayContaining([
        { path: '#/properties/code', keyword: 'minLength' },
        { path: '#/properties/code', keyword: 'maxLength' },
        { path: '#/properties/code', keyword: 'pattern' },
        { path: '#/properties/count', keyword: 'minimum' },
        { path: '#/properties/site', keyword: 'format' },
        { path: '#/properties/site', keyword: 'pattern' },
        { path: '#/properties/tags', keyword: 'maxItems' },
      ]),
    );
    expect(dig(props, 'code', 'description')).toContain('pattern');
    expect(dig(props, 'count', 'type')).toBe('integer');
  });

  it('turns oneOf (a discriminated union) into anyOf and says so', () => {
    const schema = z.object({
      v: z.discriminatedUnion('k', [
        z.object({ k: z.literal('a') }),
        z.object({ k: z.literal('b'), n: z.number() }),
      ]),
    });
    const s = sent(schema, true, true);
    const v = dig(s.schema, 'properties', 'v');
    expect(dig(v, 'oneOf')).toBeUndefined();
    expect(dig(v, 'anyOf')).toHaveLength(2);
    expect(s.relaxed).toContainEqual({ path: '#/properties/v', keyword: 'oneOf' });
  });

  it('refuses what a strict mode cannot carry, naming where', () => {
    expect(refused(z.object({ a: z.string().optional() }))).toMatch(/"a".*optional/);
    expect(refused(z.object({ a: z.string().default('x') }))).toMatch(/"a"/);
    expect(refused(z.object({ m: z.record(z.string(), z.number()) }))).toMatch(/properties\/m/);
    expect(refused(z.looseObject({ a: z.string() }))).toMatch(/additionalProperties/);
    expect(refused(z.object({ a: z.string() }).catchall(z.number()))).toMatch(/additional/);
    expect(refused(z.object({ t: z.tuple([z.string(), z.number()]) }))).toMatch(/prefixItems/);
    expect(refused(z.object({ x: z.any() }))).toMatch(/properties\/x/);
    const Node = z.object({
      name: z.string(),
      get children() {
        return z.array(Node);
      },
    });
    expect(refused(Node)).toMatch(/\$ref/);
  });

  it('refuses a zod type JSON cannot hold, strict or not', () => {
    expect(refused(z.object({ at: z.date() }), true)).toMatch(/Date/);
    expect(refused(z.object({ at: z.date() }), false)).toMatch(/Date/);
    expect(refused(z.object({ n: z.bigint() }), false)).toMatch(/BigInt/);
  });
});

describe('exportSchema, not strict', () => {
  it('keeps the exporter output, optional properties and constraints included', () => {
    const schema = z.object({ a: z.string().min(1).optional(), b: z.record(z.string(), z.int()) });
    const s = sent(schema, false, false);
    expect(dig(s.schema, '$schema')).toBeUndefined();
    expect(dig(s.schema, 'required')).toBeUndefined();
    expect(dig(s.schema, 'properties', 'a', 'minLength')).toBe(1);
    expect(s.relaxed).toEqual([]);
  });
});

describe('exportSchema, wrapping', () => {
  it('wraps an array root in an object under `items` where asked', () => {
    const s = sent(z.array(Product), true, true);
    expect(s.wrapKey).toBe('items');
    expect(s.rootIsArray).toBe(true);
    expect(s.schema).toEqual({
      type: 'object',
      properties: { items: { type: 'array', items: RECORDED } },
      required: ['items'],
      additionalProperties: false,
    });
  });

  it('wraps any other non-object root under `value`', () => {
    const s = sent(z.enum(['a', 'b']), true, true);
    expect(s.wrapKey).toBe('value');
    expect(dig(s.schema, 'properties', 'value')).toEqual({
      type: 'string',
      enum: ['a', 'b'],
    });
  });

  it('does not wrap where not asked (the text rung)', () => {
    const s = sent(z.array(Product), false, false);
    expect(s.wrapKey).toBeNull();
    expect(s.rootIsArray).toBe(true);
    expect(dig(s.schema, 'type')).toBe('array');
  });

  it('keeps a root self-reference pointing at the wrapped value', () => {
    const Node = z.array(
      z.object({
        name: z.string(),
        get children() {
          return Node;
        },
      }),
    );
    const s = sent(Node, false, true);
    expect(JSON.stringify(s.schema)).not.toContain('"$ref":"#"');
    expect(JSON.stringify(s.schema)).toContain('"$ref":"#/properties/items"');
  });
});
