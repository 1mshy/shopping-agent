// The LLM endpoint step and Settings → AI models as plain functions (S§5.12, S§5.7 "Endpoint
// service"; P2-7b), so the wording and the request bodies are tested without a browser. Every
// figure shown is the server's: prices are its integer nano-units with the decimal point moved by
// text, never divided; a context size is its integer, grouped. Server text (a model name, a price
// note, a refusal's message) is returned as plain strings for React to render as text.
//
// The key is never held here: functions that put it in a body take it as an argument and return
// the body, which the caller sends and drops.
import type {
  EndpointRecordMeta,
  LlmEndpoint,
  LlmEndpointRole,
  SetupStatusResponse,
} from '@agentic-dasher/shared';
import { ApiFailure } from '../http.ts';
import { nameAmong } from '../names.ts';
import { t, type Worded, worded } from '../strings.ts';

const l = t.llm;

/** What a failed request becomes on this screen: an ApiFailure's facts, else a network failure. */
export function toRefusal(error: unknown): Refusal {
  if (error instanceof ApiFailure) {
    return { status: error.status, code: error.code, message: error.message, fields: error.fields };
  }
  return { status: 0, code: 'network', message: '', fields: undefined };
}

/** An endpoint as GET /api/llm/endpoints shows it (apps/server/src/llm/store.ts EndpointView). */
export type EndpointView = LlmEndpoint & {
  readonly keyState: 'none' | 'set' | 'unreadable';
  readonly recordMeta: EndpointRecordMeta | null;
};

/** A probe's outcome as the routes return it (service.ts ProbeView), the fields shown. */
export type ProbeView =
  | {
      readonly ok: true;
      readonly applied: boolean;
      readonly difference: readonly unknown[] | null;
      readonly prices: { readonly incomplete: boolean; readonly note: string | null };
    }
  | { readonly ok: false; readonly reason: string; readonly message: string };

/** POST /llm/endpoints and POST …/probe (service.ts SaveResult). */
export interface SaveResult {
  readonly endpoint: EndpointView;
  readonly probe: ProbeView;
}

/** PATCH /llm/endpoints/:id (service.ts UpdateResult). */
export interface UpdateResult {
  readonly endpoint: EndpointView;
  readonly probe: ProbeView | null;
  readonly applied: boolean;
}

/** A refusal as http.ts's ApiFailure carries it. */
export interface Refusal {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly fields: Readonly<Record<string, string>> | readonly string[] | undefined;
}

/** One sentence for the screen: its tone, its text, and an unknown code to show in small type. */
export interface Said {
  readonly kind: 'ok' | 'warn' | 'error';
  readonly text: string;
  readonly code: string | null;
}

const said = (kind: Said['kind'], w: Worded): Said => ({ kind, text: w.text, code: w.code });

export const roleText = (role: string): Worded => worded(l.role, role, l.roleUnknown);
export const wireText = (wire: string): Worded => worded(l.wire, wire, l.wireUnknown);
export const probeFailureText = (reason: string): Worded =>
  worded(l.probeFailure, reason, l.probeFailureUnknown);

/** Integer nano-units as a decimal by moving the point nine places, by text (no division). */
export function nanosText(nanos: number): string {
  const digits = String(nanos).padStart(10, '0');
  const whole = digits.slice(0, -9).replace(/^0+(?=\d)/, '');
  const fraction = digits.slice(-9).replace(/0+$/, '');
  return fraction === '' ? whole : `${whole}.${fraction}`;
}

const price = (n: number | null) => (n === null ? t.unknown : nanosText(n));

type Card = NonNullable<LlmEndpoint['prices']>['standard'];
const cardText = (c: Card) =>
  l.priceParts(
    price(c.inputNanosPerMTok),
    price(c.outputNanosPerMTok),
    price(c.cacheReadNanosPerMTok),
    price(c.cacheWriteNanosPerMTok),
  );

export interface EndpointRow {
  readonly id: number;
  readonly name: string;
  readonly role: Worded;
  readonly wire: Worded;
  readonly model: string;
  readonly on: boolean;
  readonly state: string;
  readonly key: string;
  readonly lastProbe: Worded;
  readonly prices: string;
  readonly context: string | null;
  /** Things that change what the endpoint does: an open breaker, incomplete prices. */
  readonly warnings: readonly string[];
}

type Named = Pick<EndpointView, 'name' | 'model' | 'baseUrl'>;
/**
 * What an endpoint's buttons say they act on. The name is made from the use and the wire, so two can
 * have one name and one model: the host then tells them apart. Never the path, which can hold a key.
 */
export function endpointName(e: Named, all: readonly Named[]): string {
  return nameAmong(e, all, (x) => {
    const at = URL.canParse(x.baseUrl) ? new URL(x.baseUrl) : null;
    return [`${x.name}, ${x.model}`, ...(at === null ? [] : [at.host])];
  });
}

/** A row of the Settings list. `now` decides only whether the breaker is still open. */
export function endpointRow(
  e: EndpointView,
  now: number,
  formatTime: (iso: string) => string,
): EndpointRow {
  const warnings: string[] = [];
  if (e.breakerOpenUntil !== null && Date.parse(e.breakerOpenUntil) > now) {
    warnings.push(l.breakerOpen(e.consecutiveFailures, formatTime(e.breakerOpenUntil)));
  }
  const meta = e.recordMeta;
  if (meta?.prices.incomplete === true) {
    warnings.push(l.pricesIncomplete);
    if (meta.prices.note !== null) warnings.push(l.priceNote(meta.prices.note));
  }
  const last = meta?.lastProbe ?? null;
  let lastProbe: Worded;
  if (last === null) lastProbe = { text: l.neverProbed, code: null };
  else if (last.ok) lastProbe = { text: l.lastProbeOk(formatTime(last.at)), code: null };
  else {
    const why = probeFailureText(last.reason);
    lastProbe = { text: l.lastProbeFailed(formatTime(last.at), why.text), code: why.code };
  }
  let prices: string = l.pricesUnknown;
  if (e.prices !== null) {
    const parts = [cardText(e.prices.standard)];
    const long = e.prices.longPrompt;
    if (long !== null) {
      parts.push(l.longPrompt(long.aboveInputTokens.toLocaleString(), cardText(long.card)));
    }
    prices = l.prices(e.prices.currency, parts.join('; '));
  }
  const ctx = e.capabilities.contextLength;
  return {
    id: e.id,
    name: e.name,
    role: roleText(e.role),
    wire: wireText(e.wire),
    model: e.model,
    on: e.disabledAt === null,
    state: e.disabledAt === null ? l.on : l.off,
    key:
      e.keyState === 'set' ? l.keySet : e.keyState === 'unreadable' ? l.keyUnreadable : l.keyNone,
    lastProbe,
    prices,
    context: ctx === null ? null : l.contextSize(ctx.toLocaleString()),
    warnings,
  };
}

// ---- The form's request bodies ----------------------------------------------------------------

export type FormWire = 'chat_completions' | 'anthropic_messages';

/** What the form holds besides the key (which stays in its password input until submit). */
export interface FormInput {
  readonly wire: FormWire;
  /** Ignored on the Anthropic wire: the server uses the official address. */
  readonly baseUrl: string;
  readonly model: string;
  readonly role: LlmEndpointRole;
}

/** The roles the search uses (interpret and judge): the wizard saves the model for each. */
export const WIZARD_ROLES = ['planner', 'judge'] as const satisfies readonly LlmEndpointRole[];

export interface CreateBody {
  readonly name: string;
  readonly wire: FormWire;
  readonly baseUrl?: string;
  readonly model: string;
  readonly role: LlmEndpointRole;
  readonly key?: string;
}

/** POST /llm/endpoints. The key goes in, trimmed, only when one was typed. */
export function createBody(f: FormInput, key: string): CreateBody {
  return {
    name: l.defaultName(wireText(f.wire).text, roleText(f.role).text).slice(0, 100),
    wire: f.wire,
    ...(f.wire === 'chat_completions' ? { baseUrl: f.baseUrl.trim() } : {}),
    model: f.model.trim(),
    role: f.role,
    ...(key.trim() === '' ? {} : { key: key.trim() }),
  };
}

/** The wizard's saves: the same model once per role the search uses, in order. */
export function wizardBodies(f: FormInput, key: string): CreateBody[] {
  return WIZARD_ROLES.map((role) => createBody({ ...f, role }, key));
}

interface PatchFields {
  wire?: FormWire;
  baseUrl?: string;
  model?: string;
  role?: LlmEndpointRole;
  key?: string;
}

export type RetryPlan =
  | {
      readonly kind: 'patch';
      readonly body: Readonly<PatchFields & { enable: true; expectedUpdatedAt: string }>;
    }
  | { readonly kind: 'probe' };

/**
 * "Try again" on an endpoint saved switched off: a PATCH of what changed (switching it on when
 * its probe passes), or, when nothing changed and no key was typed, a probe again (then switch on).
 * A key field is sent only when the key input is not empty.
 */
export function retryPlan(row: EndpointView, f: FormInput, key: string): RetryPlan {
  const body: PatchFields = {};
  if (f.wire !== row.wire) body.wire = f.wire;
  if (f.wire === 'chat_completions' && f.baseUrl.trim() !== row.baseUrl) {
    body.baseUrl = f.baseUrl.trim();
  }
  if (f.model.trim() !== row.model) body.model = f.model.trim();
  if (f.role !== row.role) body.role = f.role;
  if (key.trim() !== '') body.key = key.trim();
  if (Object.keys(body).length === 0) return { kind: 'probe' };
  return { kind: 'patch', body: { ...body, enable: true, expectedUpdatedAt: row.updatedAt } };
}

// ---- What a save says -------------------------------------------------------------------------

/** A create's outcome (POST /llm/endpoints): on, saved off, or failed and saved off. */
export function saveSaid(r: SaveResult): Said[] {
  const role = roleText(r.endpoint.role).text;
  if (!r.probe.ok) {
    const why = probeFailureText(r.probe.reason);
    return [{ kind: 'error', text: l.failed(role, why.text), code: why.code }];
  }
  const out: Said[] = [
    r.endpoint.disabledAt === null
      ? { kind: 'ok', text: l.passed(role), code: null }
      : { kind: 'warn', text: l.savedOff(role), code: null },
  ];
  if (r.probe.prices.incomplete)
    out.push({ kind: 'warn', text: l.pricesIncompleteNow, code: null });
  return out;
}

/** An update's outcome (PATCH): `applied: false` changed nothing. */
export function updateSaid(r: UpdateResult): Said[] {
  if (!r.applied) {
    const why =
      r.probe !== null && !r.probe.ok
        ? probeFailureText(r.probe.reason)
        : { text: l.probeFailureUnknown, code: null };
    return [{ kind: 'error', text: l.notApplied(why.text), code: why.code }];
  }
  const out: Said[] = [
    { kind: 'ok', text: r.endpoint.disabledAt === null ? l.updatedOn : l.updated, code: null },
  ];
  if (r.probe?.ok === true && r.probe.prices.incomplete) {
    out.push({ kind: 'warn', text: l.pricesIncompleteNow, code: null });
  }
  return out;
}

/**
 * "Enter the key again" (a PATCH of the key alone, which neither switches on nor off): the key
 * replaced, and whether the endpoint is still off; a failure changed nothing.
 */
export function rekeySaid(r: UpdateResult): Said[] {
  if (!r.applied) return updateSaid(r);
  const out: Said[] = [
    {
      kind: 'ok',
      text: r.endpoint.disabledAt === null ? l.keyReplaced : l.keyReplacedStillOff,
      code: null,
    },
  ];
  if (r.probe?.ok === true && r.probe.prices.incomplete) {
    out.push({ kind: 'warn', text: l.pricesIncompleteNow, code: null });
  }
  return out;
}

/** The record editor opened or closed: typed edits are forgotten either way. */
export function toggleEditor(s: { editing: boolean; editedAt: string | null }): {
  editing: boolean;
  editedAt: string | null;
} {
  return { editing: !s.editing, editedAt: null };
}

/** "Test again" (POST …/probe): filled the record, agreed with it, or differs from it. */
export function probeSaid(r: SaveResult): Said[] {
  const p = r.probe;
  if (!p.ok) {
    const why = probeFailureText(p.reason);
    return [{ kind: 'error', text: l.probeFailedNow(why.text), code: why.code }];
  }
  if (p.applied) return [{ kind: 'ok', text: l.probeFilled, code: null }];
  const n = p.difference?.length ?? 0;
  return [
    n === 0
      ? { kind: 'ok', text: l.probeKept, code: null }
      : { kind: 'warn', text: l.probeDiffers(n), code: null },
  ];
}

/** A refusal in words: its code, the fields it names, and the server's sentence as text. */
export function refusalSaid(r: Refusal): Said {
  if (r.code === 'invalid' && r.status === 502) {
    return { kind: 'error', text: `${l.listUnavailable} ${l.serverSays(r.message)}`, code: null };
  }
  const base = worded(l.refusal, r.code, l.refusalUnknown);
  if (base.code !== null) return said('error', base);
  if (r.code === 'network') return said('error', base);
  const names =
    r.fields === undefined ? [] : Array.isArray(r.fields) ? r.fields : Object.keys(r.fields);
  const parts = [base.text];
  for (const name of new Set(names.map((n) => n.split('.')[0] ?? n))) {
    const words = Object.hasOwn(l.field, name) ? l.field[name] : undefined;
    if (words !== undefined) parts.push(words);
  }
  parts.push(l.serverSays(r.message));
  return { kind: 'error', text: parts.join(' '), code: null };
}

// ---- The wizard's two saves -------------------------------------------------------------------

export type RoleOutcome =
  | { readonly role: LlmEndpointRole; readonly result: SaveResult }
  | { readonly role: LlmEndpointRole; readonly refusal: Refusal };

export interface WizardSummary {
  /** At least one role has an endpoint switched on: the step is passed. */
  readonly passed: boolean;
  readonly said: readonly Said[];
  /** The roles left with no working model. */
  readonly missing: readonly LlmEndpointRole[];
  /** Endpoints saved switched off, to try again or remove. */
  readonly toFix: readonly EndpointView[];
}

export function wizardSummary(outcomes: readonly RoleOutcome[]): WizardSummary {
  const out: Said[] = [];
  const missing: LlmEndpointRole[] = [];
  const toFix: EndpointView[] = [];
  let passed = false;
  for (const o of outcomes) {
    if ('refusal' in o) {
      const why = refusalSaid(o.refusal);
      out.push({ ...why, text: l.refusedRole(roleText(o.role).text, why.text) });
      missing.push(o.role);
      continue;
    }
    out.push(...saveSaid(o.result));
    if (o.result.endpoint.disabledAt === null) passed = true;
    else {
      missing.push(o.role);
      toFix.push(o.result.endpoint);
    }
  }
  if (passed) out.push(...missingSaid(missing));
  return { passed, said: out, missing, toFix };
}

// ---- Which step shows -------------------------------------------------------------------------

/** The wizard's step after sign-in: locale, then the model step until it is passed. */
export function stepFor(s: SetupStatusResponse): 'locale' | 'llm' | 'app' {
  if (!s.locale) return 'locale';
  return s.llm ? 'app' : 'llm';
}

// ---- Editing the record by hand (PUT …/record) ------------------------------------------------

/**
 * A typed price per million tokens as integer nano-units, the decimal point moved nine places by
 * text: null when blank (a missing price, never zero), undefined when it is not a plain decimal
 * of at most nine places or is beyond the record's bound.
 */
export function decimalToNanos(text: string): number | null | undefined {
  const s = text.trim();
  if (s === '') return null;
  const m = /^(\d{1,7})(?:\.(\d{1,9}))?$/.exec(s);
  if (m === null) return undefined;
  const n = Number(`${m[1]}${(m[2] ?? '').padEnd(9, '0')}`);
  return Number.isSafeInteger(n) ? n : undefined;
}

type Prices = NonNullable<LlmEndpoint['prices']>;

/** The price form's fields as text: the stored figures written as decimals, blank when missing. */
export interface PriceForm {
  readonly currency: string;
  readonly input: string;
  readonly output: string;
  readonly cacheRead: string;
  readonly cacheWrite: string;
}

export function priceForm(p: Prices | null): PriceForm {
  const text = (n: number | null | undefined) => (n == null ? '' : nanosText(n));
  return {
    currency: p?.currency ?? '',
    input: text(p?.standard.inputNanosPerMTok),
    output: text(p?.standard.outputNanosPerMTok),
    cacheRead: text(p?.standard.cacheReadNanosPerMTok),
    cacheWrite: text(p?.standard.cacheWriteNanosPerMTok),
  };
}

/**
 * The `prices` of a record edit: the standard card as typed (the long-prompt card is kept as
 * stored), null when every field is blank, or the first field that cannot be read.
 */
export function pricesFromForm(
  stored: Prices | null,
  f: PriceForm,
): { ok: true; prices: Prices | null } | { ok: false; field: keyof PriceForm } {
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
  if (f.currency.trim() === '' && fields.every((k) => f[k].trim() === '')) {
    return { ok: true, prices: null };
  }
  const currency = f.currency.trim().toUpperCase();
  // The form of a code only: the server checks it is one with minor units, and says so.
  if (!/^[A-Z]{3}$/.test(currency)) return { ok: false, field: 'currency' };
  const read: Partial<Record<(typeof fields)[number], number | null>> = {};
  for (const k of fields) {
    const v = decimalToNanos(f[k]);
    if (v === undefined) return { ok: false, field: k };
    read[k] = v;
  }
  return {
    ok: true,
    prices: {
      currency: currency as Prices['currency'],
      standard: {
        inputNanosPerMTok: read.input ?? null,
        outputNanosPerMTok: read.output ?? null,
        cacheReadNanosPerMTok: read.cacheRead ?? null,
        cacheWriteNanosPerMTok: read.cacheWrite ?? null,
      },
      longPrompt: stored?.longPrompt ?? null,
    },
  };
}

/** The editor's snapshot: the record and the stamp it was read with, taken together. */
export interface RecordSnapshot {
  readonly capabilities: LlmEndpoint['capabilities'];
  readonly prices: Prices | null;
  readonly updatedAt: string;
}

export function recordSnapshot(e: EndpointView): RecordSnapshot {
  return { capabilities: e.capabilities, prices: e.prices, updatedAt: e.updatedAt };
}

export interface RecordEditBody {
  readonly capabilities?: Readonly<Record<string, unknown>>;
  readonly prices?: Prices | null;
  readonly expectedUpdatedAt: string;
}

/**
 * What a record edit sends: only the part changed against its snapshot (prices compared on the
 * nano figures, not the typed text), with the snapshot's stamp; null when nothing changed.
 */
export function recordEditBody(
  snap: RecordSnapshot,
  capabilities: Readonly<Record<string, unknown>>,
  form: PriceForm,
): { ok: true; body: RecordEditBody | null } | { ok: false; field: keyof PriceForm } {
  const p = pricesFromForm(snap.prices, form);
  if (!p.ok) return p;
  const pricesChanged = JSON.stringify(p.prices) !== JSON.stringify(snap.prices);
  const capsChanged = JSON.stringify(capabilities) !== JSON.stringify(snap.capabilities);
  if (!pricesChanged && !capsChanged) return { ok: true, body: null };
  return {
    ok: true,
    body: {
      ...(capsChanged ? { capabilities } : {}),
      ...(pricesChanged ? { prices: p.prices } : {}),
      expectedUpdatedAt: snap.updatedAt,
    },
  };
}

/** The list of endpoints to fix after an answer: replaced, or gone once on or removed. */
export function afterFix(
  rows: readonly EndpointView[],
  id: number,
  next: EndpointView | null,
): EndpointView[] {
  return next === null || next.disabledAt === null
    ? rows.filter((r) => r.id !== id)
    : rows.map((r) => (r.id === id ? next : r));
}

/**
 * "Enter the key again": the trimmed key with the stamp; null for an empty key. No `enable`: the
 * endpoint stays on or off as it is (a spare one switched off while another serves its role can
 * take a key; one switched off on purpose is not switched on by it).
 */
export function rekeyBody(
  e: EndpointView,
  key: string,
): { key: string; expectedUpdatedAt: string } | null {
  const k = key.trim();
  return k === '' ? null : { key: k, expectedUpdatedAt: e.updatedAt };
}

/** POST /llm/models: the trimmed key; null for an empty key (then nothing is sent). */
export function modelsBody(key: string): { key: string } | null {
  const k = key.trim();
  return k === '' ? null : { key: k };
}

/**
 * A row's answer applied to the list as it is at write time (a functional state update): the row
 * replaced, or dropped when removed; every other row, added or changed meanwhile, is kept.
 */
export function replaceOrDrop(
  rows: readonly EndpointView[],
  id: number,
  next: EndpointView | null,
): EndpointView[] {
  return next === null
    ? rows.filter((r) => r.id !== id)
    : rows.map((r) => (r.id === id ? next : r));
}

/** A row's action answered: the row and its try-again entry are replaced alike (or dropped). */
export function afterRowAction(
  state: { readonly endpoints: readonly EndpointView[]; readonly toFix: readonly EndpointView[] },
  id: number,
  next: EndpointView | null,
): { endpoints: EndpointView[]; toFix: EndpointView[] } {
  return {
    endpoints: replaceOrDrop(state.endpoints, id, next),
    toFix: afterFix(state.toFix, id, next),
  };
}

/**
 * Whether the record editor's typed edits were dropped: the endpoint's `updatedAt` moved under
 * an editor that held edits (it remounts on the fresh record).
 */
export function editLost(openedAt: string, now: string, edited: boolean): boolean {
  return edited && openedAt !== now;
}

/** The roles still without a model once one has been fixed. */
export function stillMissing(
  missing: readonly LlmEndpointRole[],
  fixed: LlmEndpointRole,
): LlmEndpointRole[] {
  return missing.filter((r) => r !== fixed);
}

/** The sentence naming the roles without a model, or none. */
export function missingSaid(missing: readonly LlmEndpointRole[]): Said[] {
  if (missing.length === 0) return [];
  const roles = missing.map((r) => roleText(r).text).join(', ');
  return [{ kind: 'warn', text: l.missingRoles(roles), code: null }];
}
