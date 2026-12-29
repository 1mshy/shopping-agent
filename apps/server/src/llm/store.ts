// The llm_endpoint row (S§4.4, migration 0010) as the endpoint service reads and writes it: the
// request schemas the routes validate with, the row's view (never its key), the key at rest, and
// the adapter built for a row. Shared by the service (service.ts) and the health job (health.ts).
import { BlockList, isIPv4, isIPv6 } from 'node:net';
import { type Database, schema } from '@agentic-dasher/db';
import {
  ChatCompletionsAdapter,
  chatCompletionsBaseUrlProblem,
  EndpointKey,
  MessagesAdapter,
  type ProbeFetch,
  probeBaseUrlProblem,
  type WireAdapter,
} from '@agentic-dasher/llm';
import {
  EndpointBaseUrl,
  EndpointCapabilities,
  EndpointPrices,
  EndpointRecordMeta,
  type LlmEndpoint,
  LlmEndpointRole,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { hostAllowed } from '../auth/host.ts';
import type { SecretBox } from '../secrets/index.ts';

export type Row = typeof schema.llmEndpoint.$inferSelect;
export const T = schema.llmEndpoint;

/** The wires an endpoint can be saved on: those with an adapter (S§5.7; no Responses adapter yet). */
export const SERVED_WIRES = ['chat_completions', 'anthropic_messages'] as const;
export type ServedWire = (typeof SERVED_WIRES)[number];
/** The Messages wire's base URL when none is given: the official API (S§5.12 "Anthropic (Claude)"). */
export const MESSAGES_BASE_URL = 'https://api.anthropic.com/v1';

/** A refusal of the endpoint service. Its message and fields never carry a submitted value. */
export class LlmError extends Error {
  override name = 'LlmError';
  /** `refused`: the endpoint refused the key; `unavailable`: it could not be asked. */
  readonly code: 'invalid' | 'not_found' | 'conflict' | 'refused' | 'unavailable';
  readonly fields: readonly string[];
  constructor(code: LlmError['code'], message: string, fields: readonly string[] = []) {
    super(message);
    this.code = code;
    this.fields = fields;
  }
}

/** One line: no control character, no line or paragraph separator, no space at either end. */
const oneLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\u2028\u2029]+$/u)
    .refine((s) => s.trim() === s);
/**
 * The one refusal of a key that is not one. Run records and log lines are scrubbed of the key by
 * string matching, and a short dummy key (`none`, `test`) would blank ordinary words in them; a key
 * of visible ASCII with no `"` or `\` is its own JSON-escaped form, so a JSON echo of it is caught.
 */
export const KEY_TOO_SHORT =
  'a key is 8 to 1,000 characters of visible ASCII with no space, quote or backslash: leave the key empty for a server that needs none';
export const KEY_MIN = 8;
/** A key: 8 to 1,000 characters from 0x21 to 0x7E, except `"` and `\`. */
const Key = z
  .string()
  .min(KEY_MIN, KEY_TOO_SHORT)
  .max(1000, KEY_TOO_SHORT)
  .regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/, KEY_TOO_SHORT);
const fields = { name: oneLine(100), model: oneLine(200), role: LlmEndpointRole };

export const CreateInput = z.strictObject({
  ...fields,
  wire: z.string(),
  baseUrl: z.string().max(2000).optional(),
  key: Key.optional(),
  /** Enable it once the probe passes (default); false saves it switched off. */
  enable: z.boolean().default(true),
  /** Switch off the endpoint now serving the role, in the same transaction. */
  replace: z.boolean().default(false),
});
export const UpdateInput = z.strictObject({
  name: fields.name.optional(),
  model: fields.model.optional(),
  role: fields.role.optional(),
  wire: z.string().optional(),
  baseUrl: z.string().max(2000).optional(),
  /** A new key; null removes it. Omitted: the stored key is kept (unless the host changes). */
  key: Key.nullable().optional(),
  /** Switch it on (when its probe passes, or it holds a record) or off; absent: kept. */
  enable: z.boolean().optional(),
  replace: z.boolean().default(false),
  /** The `updatedAt` the form was loaded with: refused (409) when the row changed since. */
  expectedUpdatedAt: z.string().max(64).optional(),
});
export const EnableInput = z.strictObject({ replace: z.boolean().default(false) });
export const RecordInput = z
  .strictObject({
    capabilities: EndpointCapabilities.optional(),
    prices: EndpointPrices.nullable().optional(),
    expectedUpdatedAt: z.string().max(64).optional(),
  })
  .refine((v) => v.capabilities !== undefined || v.prices !== undefined, 'nothing to edit');
export const ModelsInput = z.strictObject({ key: Key });

/** Parses a request body; a refusal names the failing paths only. */
export function parse<S extends z.ZodType>(s: S, input: unknown): z.output<S> {
  const r = s.safeParse(input);
  if (r.success) return r.data;
  const paths = [...new Set(r.error.issues.map((i) => i.path.map(String).join('.')))];
  const short = r.error.issues.some((i) => i.message === KEY_TOO_SHORT);
  throw new LlmError('invalid', short ? KEY_TOO_SHORT : 'the request is not valid', paths);
}

/**
 * The addresses a key may reach over plain http: loopback, private and link-local, and the shared
 * address space of carrier-grade NAT (overlay networks such as Tailscale). An IPv4-mapped IPv6
 * address is matched by its IPv4 address (BlockList does that); no other embedding is.
 */
const LOCAL_ADDRESSES = (() => {
  const list = new BlockList();
  for (const [net, bits] of [
    ['127.0.0.0', 8],
    ['10.0.0.0', 8],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
    ['169.254.0.0', 16],
    ['100.64.0.0', 10],
  ] as const) {
    list.addSubnet(net, bits, 'ipv4');
  }
  list.addAddress('::1', 'ipv6');
  list.addSubnet('fc00::', 7, 'ipv6');
  list.addSubnet('fe80::', 10, 'ipv6');
  return list;
})();

/**
 * Whether a key may go to this host (as the URL parser wrote it) over plain http: a loopback,
 * private or link-local address, or a local name (S§5.13's, never written with a trailing dot).
 */
function localTarget(url: URL): boolean {
  const name = url.hostname;
  if (isIPv4(name)) return LOCAL_ADDRESSES.check(name, 'ipv4');
  if (name.startsWith('[')) {
    const inner = name.slice(1, -1);
    return isIPv6(inner) && LOCAL_ADDRESSES.check(inner, 'ipv6');
  }
  return !name.endsWith('.') && hostAllowed(url.host, []);
}

/**
 * The wire and base URL checks of a save (S§5.7, S§5.15): the probe's own check, the record's form,
 * the Chat Completions wire's refusals (Anthropic's compatibility endpoint), and a key sent over
 * plain http only to a loopback, private or link-local address or a local name, never across the
 * internet in clear.
 */
export function checkTarget(wire: string, baseUrl: string, hasKey: boolean): ServedWire {
  if (wire === 'responses') {
    throw new LlmError('invalid', 'the Responses wire has no adapter yet', ['wire']);
  }
  if (!(SERVED_WIRES as readonly string[]).includes(wire)) {
    throw new LlmError('invalid', 'unknown wire', ['wire']);
  }
  const problem =
    probeBaseUrlProblem(baseUrl) ??
    (EndpointBaseUrl.safeParse(baseUrl).success ? null : 'the base URL is not an http(s) URL') ??
    (wire === 'chat_completions' ? chatCompletionsBaseUrlProblem(baseUrl) : null);
  if (problem !== null) throw new LlmError('invalid', problem, ['baseUrl']);
  if (wire === 'anthropic_messages' && !hasKey) {
    throw new LlmError('invalid', 'the Messages wire needs a key', ['key']);
  }
  const url = new URL(baseUrl);
  if (hasKey && url.protocol === 'http:' && !localTarget(url)) {
    const message =
      'a key goes over plain http only to a loopback, private or link-local address or a local name: use https';
    throw new LlmError('invalid', message, ['key']);
  }
  return wire as ServedWire;
}

/**
 * The key's SecretBox context: the row, its creation instant (a reused id is another endpoint),
 * its wire and its base URL. A ciphertext copied to another row, or a row edited to another host
 * outside the service, does not decrypt, so the key can only reach the host it was entered for.
 */
export function keyContext(row: Pick<Row, 'id' | 'createdAt' | 'wire' | 'baseUrl'>): string {
  return `llm_endpoint:${row.id}:${row.createdAt}:${row.wire}:${row.baseUrl}`;
}

export type KeyState = 'none' | 'set' | 'unreadable';

/** The stored key, opaque; `unreadable` when it does not decrypt (a changed master key). */
export function readKey(secrets: SecretBox, row: Row): EndpointKey | null | 'unreadable' {
  if (row.authEnc === null) return null;
  try {
    return new EndpointKey(secrets.decryptString(row.authEnc, keyContext(row)));
  } catch {
    return 'unreadable';
  }
}

export function adapterFor(wire: string | null, fetch: ProbeFetch | undefined): WireAdapter {
  return wire === 'anthropic_messages'
    ? new MessagesAdapter(fetch === undefined ? {} : { fetch })
    : new ChatCompletionsAdapter(fetch === undefined ? {} : { fetch });
}

export function capabilitiesOf(row: Row): EndpointCapabilities {
  const parsed = EndpointCapabilities.safeParse(row.capabilities);
  return parsed.success ? parsed.data : UNKNOWN_CAPABILITIES;
}

export function pricesOf(row: Row): EndpointPrices | null {
  if (row.priceCurrency === null) return null;
  const card = (...[i, o, r, w]: (number | null)[]) => ({
    inputNanosPerMTok: i ?? null,
    outputNanosPerMTok: o ?? null,
    cacheReadNanosPerMTok: r ?? null,
    cacheWriteNanosPerMTok: w ?? null,
  });
  const parsed = EndpointPrices.safeParse({
    currency: row.priceCurrency,
    standard: card(
      row.inputPriceNanosPerMtok,
      row.outputPriceNanosPerMtok,
      row.cacheReadPriceNanosPerMtok,
      row.cacheWritePriceNanosPerMtok,
    ),
    longPrompt:
      row.tier2ThresholdTokens === null
        ? null
        : {
            aboveInputTokens: row.tier2ThresholdTokens,
            card: card(
              row.tier2InputPriceNanosPerMtok,
              row.tier2OutputPriceNanosPerMtok,
              row.tier2CacheReadPriceNanosPerMtok,
              row.tier2CacheWritePriceNanosPerMtok,
            ),
          },
  });
  return parsed.success ? parsed.data : null;
}

/** The columns of a price record (null clears them all). */
export function priceColumns(p: EndpointPrices | null) {
  const s = p?.standard;
  const l = p?.longPrompt ?? null;
  return {
    priceCurrency: p?.currency ?? null,
    inputPriceNanosPerMtok: s?.inputNanosPerMTok ?? null,
    outputPriceNanosPerMtok: s?.outputNanosPerMTok ?? null,
    cacheReadPriceNanosPerMtok: s?.cacheReadNanosPerMTok ?? null,
    cacheWritePriceNanosPerMtok: s?.cacheWriteNanosPerMTok ?? null,
    tier2ThresholdTokens: l?.aboveInputTokens ?? null,
    tier2InputPriceNanosPerMtok: l?.card.inputNanosPerMTok ?? null,
    tier2OutputPriceNanosPerMtok: l?.card.outputNanosPerMTok ?? null,
    tier2CacheReadPriceNanosPerMtok: l?.card.cacheReadNanosPerMTok ?? null,
    tier2CacheWritePriceNanosPerMtok: l?.card.cacheWriteNanosPerMTok ?? null,
  };
}

/** The breaker columns of an endpoint pointed somewhere new: closed, no failure, no call yet. */
export const BREAKER_RESET = {
  consecutiveFailures: 0,
  lastFailureAt: null,
  breakerOpenUntil: null,
  workedAt: null,
};

/** What the record cannot say in its columns (migration 0013); null when nothing is known. */
export function metaOf(row: Row): EndpointRecordMeta | null {
  const parsed = EndpointRecordMeta.safeParse(row.recordMeta);
  return parsed.success ? parsed.data : null;
}

/**
 * An endpoint as the API shows it: the shared record, the key's state (never the key), and the
 * record's meta (where its figures came from, incomplete prices, hand edits, the last probe).
 */
export type EndpointView = LlmEndpoint & {
  readonly keyState: KeyState;
  readonly recordMeta: EndpointRecordMeta | null;
};

export function viewOf(row: Row, secrets: SecretBox): EndpointView {
  const key = readKey(secrets, row);
  const meta = metaOf(row);
  return {
    id: row.id,
    name: row.name ?? `endpoint ${row.id}`,
    wire: row.wire ?? 'chat_completions',
    baseUrl: row.baseUrl,
    model: row.modelId,
    role: row.role,
    hasKey: row.authEnc !== null,
    createdAt: row.createdAt ?? '',
    updatedAt: row.updatedAt ?? '',
    disabledAt: row.disabledAt,
    capabilities: capabilitiesOf(row),
    capabilitiesProbedAt: row.capabilitiesProbedAt,
    prices: pricesOf(row),
    consecutiveFailures: row.consecutiveFailures ?? 0,
    lastFailureAt: row.lastFailureAt,
    breakerOpenUntil: row.breakerOpenUntil,
    keyState: key === null ? 'none' : key === 'unreadable' ? 'unreadable' : 'set',
    // Scrubbed again on the way out: a meta stored before its strings were scrubbed shows no key.
    recordMeta: meta === null || key === null || key === 'unreadable' ? meta : scrubMeta(meta, key),
  };
}

/**
 * A record meta with its free text scrubbed of the key: the price note, the one string that can
 * carry server text. Every other string is the code's own (a source, a failure reason, an instant)
 * and is left as it is, since a key may hold one of those words and the schema takes no other.
 * The note is kept within its bound (`[REDACTED]` is longer than the run of 8 it hides).
 */
export function scrubMeta(meta: EndpointRecordMeta, key: EndpointKey): EndpointRecordMeta {
  if (meta.prices.note === null) return meta;
  const note = scrubText(meta.prices.note, key);
  return { ...meta, prices: { ...meta.prices, note: note.slice(0, 1000).toWellFormed() } };
}

/**
 * The columns that make a connection: the row's creation, its wire, base URL, model and key. A
 * breaker's reports, its trial call and the health job's miss count belong to one connection.
 */
export type Connection = Pick<Row, 'createdAt' | 'wire' | 'baseUrl' | 'modelId' | 'authEnc'>;

export function sameConnection(a: Connection, b: Connection): boolean {
  const key =
    a.authEnc === null ? b.authEnc === null : b.authEnc !== null && a.authEnc.equals(b.authEnc);
  return (
    key &&
    a.createdAt === b.createdAt &&
    a.wire === b.wire &&
    a.baseUrl === b.baseUrl &&
    a.modelId === b.modelId
  );
}

/** A connection as a map key, with the row's id (two rows are two connections). */
export function connectionKey(row: Connection & Pick<Row, 'id'>): string {
  return JSON.stringify([
    row.id,
    row.createdAt,
    row.wire,
    row.baseUrl,
    row.modelId,
    row.authEnc === null ? null : Buffer.from(row.authEnc).toString('base64'),
  ]);
}

const REDACTED = '[REDACTED]';
/** The shortest run of an encoded form of the key that is hidden. */
const ENCODED_RUN = 12;

/**
 * The forms a key may be echoed in besides its own text: its base64 at each of the three byte
 * alignments (the characters that depend on the key's bytes only, so padding and what stood
 * before it do not matter), in the standard and the URL-safe alphabet, and its percent-encoding.
 */
function encodedForms(key: string): { exact: string[]; anyCase: string[] } {
  const bytes = Buffer.from(key, 'utf8');
  const exact: string[] = [];
  for (let o = 0; o < 3; o++) {
    const b64 = Buffer.concat([Buffer.alloc(o), bytes]).toString('base64');
    const core = b64.slice(Math.ceil((8 * o) / 6), Math.floor((8 * (o + bytes.length)) / 6));
    exact.push(core, core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  const pct = encodeURIComponent(key);
  return { exact, anyCase: pct === key ? [] : [pct] };
}

/** ASCII letters lower-cased, so a position in the folded text is the same in the text. */
const fold = (s: string) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

/** The text with every run of ENCODED_RUN characters of an encoded form of the key hidden. */
function hideEncoded(text: string, key: string): string {
  const hidden = new Array<boolean>(text.length).fill(false);
  const hide = (haystack: string, form: string) => {
    const n = Math.min(ENCODED_RUN, form.length);
    for (let i = 0; i + n <= form.length; i++) {
      const piece = form.slice(i, i + n);
      for (let at = haystack.indexOf(piece); at !== -1; at = haystack.indexOf(piece, at + 1)) {
        hidden.fill(true, at, at + n);
      }
    }
  };
  const forms = encodedForms(key);
  for (const form of forms.exact) hide(text, form);
  for (const form of forms.anyCase) hide(fold(text), fold(form));
  if (!hidden.includes(true)) return text;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (!hidden[i]) out += text[i];
    else if (i === 0 || !hidden[i - 1]) out += REDACTED;
  }
  return out.toWellFormed();
}

/** A text scrubbed of the key in its own form (any case, any run of 8) and its encoded forms. */
export function scrubText(text: string, key: EndpointKey): string {
  return hideEncoded(key.scrub(text), key.reveal());
}

/** Every string in a JSON-like value scrubbed of the key, keys of objects included. */
export function scrubDeep<X>(value: X, key: EndpointKey): X {
  if (typeof value === 'string') return scrubText(value, key) as X;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, key)) as X;
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [scrubText(k, key), scrubDeep(v, key)]),
    ) as X;
  }
  return value;
}

export function rowById(db: Database, id: number): Row | undefined {
  return db.orm.select().from(T).where(eq(T.id, id)).get();
}

/** The ISO instant of the S§4 timestamp form. */
export const iso = (ms: number) => new Date(Math.floor(ms)).toISOString();
