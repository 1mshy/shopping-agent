// The LLM endpoint step and Settings list (S§5.12, S§5.7 "Endpoint service"; P2-7b): the list's
// rows in words, the form's request bodies, a save's outcome in words, and which wizard step shows.
import { EndpointProbeFailure, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import {
  afterFix,
  afterRowAction,
  createBody,
  decimalToNanos,
  type EndpointView,
  editLost,
  endpointRow,
  type FormInput,
  missingSaid,
  modelsBody,
  nanosText,
  priceForm,
  pricesFromForm,
  probeFailureText,
  probeSaid,
  recordEditBody,
  recordSnapshot,
  refusalSaid,
  rekeyBody,
  rekeySaid,
  replaceOrDrop,
  retryPlan,
  type SaveResult,
  saveSaid,
  stepFor,
  stillMissing,
  toggleEditor,
  type UpdateResult,
  updateSaid,
  WIZARD_ROLES,
  wizardBodies,
  wizardSummary,
} from './endpoints.ts';

const KEY = 'sk-made-up-0123456789';
const NOW = Date.parse('2026-12-16T09:00:00Z');
const fmt = (iso: string) => `<${iso}>`;
const word = (m: Readonly<Record<string, string>>, k: string): string => m[k] ?? `missing ${k}`;

function view(over: Partial<EndpointView> = {}): EndpointView {
  return {
    id: 3,
    name: 'Claude for judging',
    wire: 'anthropic_messages',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-x',
    role: 'judge',
    hasKey: true,
    createdAt: '2026-12-16T08:00:00.000Z',
    updatedAt: '2026-12-16T08:00:00.000Z',
    disabledAt: null,
    capabilities: UNKNOWN_CAPABILITIES,
    capabilitiesProbedAt: null,
    prices: null,
    consecutiveFailures: 0,
    lastFailureAt: null,
    breakerOpenUntil: null,
    keyState: 'set',
    recordMeta: null,
    ...over,
  };
}

const META = {
  sources: { contextLength: null, maxOutputTokens: null, prices: null },
  prices: { incomplete: false, note: null },
  editedByHand: { capabilities: false, prices: false },
  lastProbe: null,
} as const;

const okProbe = {
  ok: true as const,
  applied: true,
  difference: null,
  prices: { incomplete: false, note: null },
};
const failedProbe = (reason: string) => ({ ok: false as const, reason, message: 'm' });

describe('the list row', () => {
  it('words a switched-on endpoint with a key that was never probed', () => {
    const row = endpointRow(view(), NOW, fmt);
    expect(row.name).toBe('Claude for judging');
    expect(row.role.text).toBe(word(t.llm.role, 'judge'));
    expect(row.wire.text).toBe(word(t.llm.wire, 'anthropic_messages'));
    expect(row.model).toBe('claude-x');
    expect(row.on).toBe(true);
    expect(row.state).toBe(t.llm.on);
    expect(row.key).toBe(t.llm.keySet);
    expect(row.lastProbe.text).toBe(t.llm.neverProbed);
    expect(row.warnings).toEqual([]);
    expect(row.prices).toBe(t.llm.pricesUnknown);
  });

  it('says off, no key, an unreadable key, and an unknown role or wire with its code', () => {
    expect(endpointRow(view({ disabledAt: view().createdAt }), NOW, fmt).state).toBe(t.llm.off);
    expect(endpointRow(view({ hasKey: false, keyState: 'none' }), NOW, fmt).key).toBe(
      t.llm.keyNone,
    );
    expect(endpointRow(view({ keyState: 'unreadable' }), NOW, fmt).key).toBe(t.llm.keyUnreadable);
    const odd = endpointRow(view({ role: 'oracle' as never, wire: 'smoke' as never }), NOW, fmt);
    expect(odd.role).toEqual({ text: t.llm.roleUnknown, code: 'oracle' });
    expect(odd.wire).toEqual({ text: t.llm.wireUnknown, code: 'smoke' });
  });

  it('says an open breaker pauses it and when it is tried again; a closed one says nothing', () => {
    const open = view({
      consecutiveFailures: 3,
      lastFailureAt: '2026-12-16T08:59:00.000Z',
      breakerOpenUntil: '2026-12-16T09:05:00.000Z',
    });
    expect(endpointRow(open, NOW, fmt).warnings).toEqual([
      t.llm.breakerOpen(3, '<2026-12-16T09:05:00.000Z>'),
    ]);
    const past = { ...open, breakerOpenUntil: '2026-12-16T08:59:30.000Z' };
    expect(endpointRow(past, NOW, fmt).warnings).toEqual([]);
  });

  it('says incomplete prices leave the spend cap unenforced, with the note as text', () => {
    const row = endpointRow(
      view({
        recordMeta: { ...META, prices: { incomplete: true, note: '<b>tiered</b>' } },
      }),
      NOW,
      fmt,
    );
    expect(row.warnings).toEqual([t.llm.pricesIncomplete, t.llm.priceNote('<b>tiered</b>')]);
  });

  it('words the last probe: passed, or failed with each reason, an unknown one with its code', () => {
    const at = '2026-12-16T08:30:00.000Z';
    expect(
      endpointRow(view({ recordMeta: { ...META, lastProbe: { ok: true, at } } }), NOW, fmt)
        .lastProbe,
    ).toEqual({ text: t.llm.lastProbeOk(`<${at}>`), code: null });
    const failed = endpointRow(
      view({
        recordMeta: { ...META, lastProbe: { ok: false, at, reason: 'unauthenticated' } },
      }),
      NOW,
      fmt,
    );
    expect(failed.lastProbe).toEqual({
      text: t.llm.lastProbeFailed(`<${at}>`, word(t.llm.probeFailure, 'unauthenticated')),
      code: null,
    });
  });

  it('shows the stored prices and context size as stored, nano-units shifted, never computed', () => {
    const row = endpointRow(
      view({
        capabilities: { ...UNKNOWN_CAPABILITIES, contextLength: 200000 },
        prices: {
          currency: 'USD',
          standard: {
            inputNanosPerMTok: 3_000_000_000,
            outputNanosPerMTok: 15_000_000_000,
            cacheReadNanosPerMTok: 300_000_000,
            cacheWriteNanosPerMTok: null,
          },
          longPrompt: null,
        },
      }),
      NOW,
      fmt,
    );
    expect(row.prices).toBe(t.llm.prices('USD', t.llm.priceParts('3', '15', '0.3', t.unknown)));
    expect(row.context).toBe(t.llm.contextSize((200000).toLocaleString()));
  });

  it('shifts nano-units by text: whole, fractional, tiny and zero', () => {
    expect(nanosText(3_000_000_000)).toBe('3');
    expect(nanosText(3_750_000_000)).toBe('3.75');
    expect(nanosText(1)).toBe('0.000000001');
    expect(nanosText(0)).toBe('0');
    expect(nanosText(123_456_789_012_345)).toBe('123456.789012345');
  });
});

describe('every probe failure reason has words', () => {
  it('walks the shared list; an unknown reason falls back with its code', () => {
    for (const reason of EndpointProbeFailure.options) {
      const w = probeFailureText(reason);
      expect(w.code).toBeNull();
      expect(w.text).toBe(word(t.llm.probeFailure, reason));
    }
    expect(probeFailureText('melted')).toEqual({ text: t.llm.probeFailureUnknown, code: 'melted' });
  });
});

const openai: FormInput = {
  wire: 'chat_completions',
  baseUrl: ' https://openrouter.ai/api/v1 ',
  model: ' some/model ',
  role: 'planner',
};
const claude: FormInput = {
  wire: 'anthropic_messages',
  baseUrl: '',
  model: 'claude-x',
  role: 'judge',
};

describe('the request bodies', () => {
  it('builds an OpenAI-compatible create with the key only when one was typed', () => {
    expect(createBody(openai, KEY)).toEqual({
      name: t.llm.defaultName(word(t.llm.wire, 'chat_completions'), word(t.llm.role, 'planner')),
      wire: 'chat_completions',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'some/model',
      role: 'planner',
      key: KEY,
    });
    expect(createBody(openai, '')).not.toHaveProperty('key');
  });

  it('builds an Anthropic create with no base URL (the server uses the official one)', () => {
    const body = createBody(claude, KEY);
    expect(body).not.toHaveProperty('baseUrl');
    expect(body).toMatchObject({ wire: 'anthropic_messages', model: 'claude-x', key: KEY });
  });

  it('the wizard saves the chosen model once per role the search uses, planner then judge', () => {
    expect(WIZARD_ROLES).toEqual(['planner', 'judge']);
    const bodies = wizardBodies(claude, KEY);
    expect(bodies.map((b) => b.role)).toEqual(['planner', 'judge']);
    expect(bodies.every((b) => b.key === KEY && b.model === 'claude-x')).toBe(true);
  });

  it('a try-again sends only what changed, never a key field when the key input is empty', () => {
    const row = view({ wire: 'chat_completions', baseUrl: 'https://a.example/v1', model: 'm1' });
    const form: FormInput = {
      wire: 'chat_completions',
      baseUrl: 'https://a.example/v1',
      model: 'm2',
      role: 'judge',
    };
    expect(retryPlan(row, form, '')).toEqual({
      kind: 'patch',
      body: { model: 'm2', enable: true, expectedUpdatedAt: row.updatedAt },
    });
    const withKey = retryPlan(row, form, KEY);
    expect(withKey.kind === 'patch' && withKey.body.key).toBe(KEY);
  });

  it('a try-again with nothing changed and no key probes again', () => {
    const row = view();
    expect(retryPlan(row, claude, '')).toEqual({ kind: 'probe' });
    expect(retryPlan(row, claude, KEY)).toEqual({
      kind: 'patch',
      body: { key: KEY, enable: true, expectedUpdatedAt: row.updatedAt },
    });
  });
});

describe('what a save says', () => {
  const role = word(t.llm.role, 'judge');
  it('a create that passed and is on', () => {
    const said = saveSaid({ endpoint: view(), probe: okProbe });
    expect(said).toEqual([{ kind: 'ok', text: t.llm.passed(role), code: null }]);
  });

  it('a create that passed with incomplete prices says the spend cap cannot be enforced', () => {
    const said = saveSaid({
      endpoint: view(),
      probe: { ...okProbe, prices: { incomplete: true, note: 'n' } },
    });
    expect(said.map((s) => s.text)).toEqual([t.llm.passed(role), t.llm.pricesIncompleteNow]);
  });

  it('a create whose probe failed is saved switched off, with its reason', () => {
    const said = saveSaid({
      endpoint: view({ disabledAt: view().createdAt }),
      probe: failedProbe('not_found'),
    });
    expect(said).toEqual([
      {
        kind: 'error',
        text: t.llm.failed(role, word(t.llm.probeFailure, 'not_found')),
        code: null,
      },
    ]);
    const odd = saveSaid({ endpoint: view({ disabledAt: 'x' }), probe: failedProbe('melted') });
    expect(odd[0]).toEqual({
      kind: 'error',
      text: t.llm.failed(role, t.llm.probeFailureUnknown),
      code: 'melted',
    });
  });

  it('an update that answers applied: false says nothing was changed', () => {
    const said = updateSaid({
      endpoint: view(),
      probe: failedProbe('unauthenticated'),
      applied: false,
    });
    expect(said).toEqual([
      {
        kind: 'error',
        text: t.llm.notApplied(word(t.llm.probeFailure, 'unauthenticated')),
        code: null,
      },
    ]);
  });

  it('an applied update says saved, and switched on when it is', () => {
    expect(updateSaid({ endpoint: view(), probe: okProbe, applied: true })[0]?.text).toBe(
      t.llm.updatedOn,
    );
    expect(
      updateSaid({ endpoint: view({ disabledAt: 'x' }), probe: null, applied: true })[0]?.text,
    ).toBe(t.llm.updated);
  });

  it('a probe again: filled, kept, or differing in n places', () => {
    expect(probeSaid({ endpoint: view(), probe: okProbe })[0]?.text).toBe(t.llm.probeFilled);
    expect(
      probeSaid({ endpoint: view(), probe: { ...okProbe, applied: false, difference: [] } })[0]
        ?.text,
    ).toBe(t.llm.probeKept);
    const diff = [{ field: 'prices', stored: null, probed: null }];
    expect(
      probeSaid({ endpoint: view(), probe: { ...okProbe, applied: false, difference: diff } })[0]
        ?.text,
    ).toBe(t.llm.probeDiffers(1));
    expect(probeSaid({ endpoint: view(), probe: failedProbe('unreachable') })[0]).toEqual({
      kind: 'error',
      text: t.llm.probeFailedNow(word(t.llm.probeFailure, 'unreachable')),
      code: null,
    });
  });
});

describe('a refusal in words', () => {
  it('a key that is too short (or has a space, quote or backslash), with the server sentence', () => {
    const said = refusalSaid({
      status: 400,
      code: 'invalid',
      message: 'a key is 8 to…',
      fields: ['key'],
    });
    expect(said.text).toBe(
      `${word(t.llm.refusal, 'invalid')} ${word(t.llm.field, 'key')} ${t.llm.serverSays('a key is 8 to…')}`,
    );
    expect(said.code).toBeNull();
  });

  it('a key over plain http to a public address names the key field too', () => {
    const said = refusalSaid({
      status: 400,
      code: 'invalid',
      message: 'use https',
      fields: ['key'],
    });
    expect(said.text).toContain(word(t.llm.field, 'key'));
    expect(said.text).toContain('use https');
  });

  it("Anthropic's base URL on the OpenAI-compatible wire names the base URL", () => {
    const said = refusalSaid({ status: 400, code: 'invalid', message: 'm', fields: ['baseUrl'] });
    expect(said.text).toContain(word(t.llm.field, 'baseUrl'));
  });

  it('a refused key on the model list, a role taken, a missing row, the network', () => {
    expect(
      refusalSaid({ status: 400, code: 'invalid_credentials', message: 'm', fields: ['key'] }).text,
    ).toContain(word(t.llm.refusal, 'invalid_credentials'));
    expect(
      refusalSaid({ status: 409, code: 'already_set', message: 'm', fields: ['role'] }).text,
    ).toContain(word(t.llm.refusal, 'already_set'));
    expect(
      refusalSaid({ status: 404, code: 'not_found', message: 'm', fields: [] }).text,
    ).toContain(word(t.llm.refusal, 'not_found'));
    expect(refusalSaid({ status: 0, code: 'network', message: 'm', fields: undefined }).text).toBe(
      word(t.llm.refusal, 'network'),
    );
  });

  it('the model list that could not be read (502) says try again', () => {
    expect(refusalSaid({ status: 502, code: 'invalid', message: 'm', fields: [] }).text).toBe(
      `${t.llm.listUnavailable} ${t.llm.serverSays('m')}`,
    );
  });

  it('an unknown code falls back with its code', () => {
    const said = refusalSaid({ status: 418, code: 'teapot', message: 'm', fields: [] });
    expect(said).toEqual({ kind: 'error', text: t.llm.refusalUnknown, code: 'teapot' });
  });
});

describe('the two-role sequence', () => {
  const passed = (role: 'planner' | 'judge'): SaveResult => ({
    endpoint: view({ role }),
    probe: okProbe,
  });
  const failed = (role: 'planner' | 'judge'): SaveResult => ({
    endpoint: view({ role, disabledAt: 'x' }),
    probe: failedProbe('unavailable'),
  });

  it('both pass: the step is passed, nothing missing', () => {
    const s = wizardSummary([
      { role: 'planner', result: passed('planner') },
      { role: 'judge', result: passed('judge') },
    ]);
    expect(s.passed).toBe(true);
    expect(s.missing).toEqual([]);
    expect(s.said.map((x) => x.text)).toEqual([
      t.llm.passed(word(t.llm.role, 'planner')),
      t.llm.passed(word(t.llm.role, 'judge')),
    ]);
  });

  it('the first passes and the second fails: passed, and the screen names the role with no model', () => {
    const s = wizardSummary([
      { role: 'planner', result: passed('planner') },
      { role: 'judge', result: failed('judge') },
    ]);
    expect(s.passed).toBe(true);
    expect(s.missing).toEqual(['judge']);
    expect(s.said.at(-1)?.text).toBe(t.llm.missingRoles(word(t.llm.role, 'judge')));
    expect(s.toFix.map((e) => e.role)).toEqual(['judge']);
  });

  it('a refusal on both: not passed, nothing to fix', () => {
    const refusal = { status: 400, code: 'invalid', message: 'm', fields: ['key'] };
    const s = wizardSummary([
      { role: 'planner', refusal },
      { role: 'judge', refusal },
    ]);
    expect(s.passed).toBe(false);
    expect(s.toFix).toEqual([]);
    expect(s.said[0]?.text).toBe(
      t.llm.refusedRole(word(t.llm.role, 'planner'), refusalSaid(refusal).text),
    );
  });
});

describe('which step shows', () => {
  it('locale first, then the model step until it is passed, then the app', () => {
    expect(stepFor({ password: true, locale: false, llm: false })).toBe('locale');
    expect(stepFor({ password: true, locale: true, llm: false })).toBe('llm');
    expect(stepFor({ password: true, locale: true, llm: true })).toBe('app');
  });
});

describe('editing the record by hand', () => {
  it('reads a typed price as nano-units by moving the point, by text', () => {
    expect(decimalToNanos('')).toBeNull();
    expect(decimalToNanos(' 3 ')).toBe(3_000_000_000);
    expect(decimalToNanos('0.3')).toBe(300_000_000);
    expect(decimalToNanos('3.75')).toBe(3_750_000_000);
    expect(decimalToNanos('0.000000001')).toBe(1);
    expect(decimalToNanos('0.0000000001')).toBeUndefined();
    expect(decimalToNanos('-1')).toBeUndefined();
    expect(decimalToNanos('1e3')).toBeUndefined();
    expect(decimalToNanos('99999999')).toBeUndefined();
  });

  it('round-trips with nanosText', () => {
    for (const n of [0, 1, 300_000_000, 3_750_000_000, 9_007_199_254_740_991]) {
      expect(decimalToNanos(nanosText(n))).toBe(n);
    }
  });

  const stored = {
    currency: 'USD' as const,
    standard: {
      inputNanosPerMTok: 3_000_000_000,
      outputNanosPerMTok: 15_000_000_000,
      cacheReadNanosPerMTok: 300_000_000,
      cacheWriteNanosPerMTok: 3_750_000_000,
    },
    longPrompt: null,
  };

  it('fills the price form from the stored prices and builds the body back unchanged', () => {
    const form = priceForm(stored);
    expect(form).toEqual({
      currency: 'USD',
      input: '3',
      output: '15',
      cacheRead: '0.3',
      cacheWrite: '3.75',
    });
    expect(pricesFromForm(stored, form)).toEqual({ ok: true, prices: stored });
  });

  it('a blank price is missing (null), all blank clears the prices, a bad one names its field', () => {
    const blank = { currency: 'usd', input: '1', output: '', cacheRead: '', cacheWrite: '' };
    expect(pricesFromForm(null, blank)).toEqual({
      ok: true,
      prices: {
        currency: 'USD',
        standard: {
          inputNanosPerMTok: 1_000_000_000,
          outputNanosPerMTok: null,
          cacheReadNanosPerMTok: null,
          cacheWriteNanosPerMTok: null,
        },
        longPrompt: null,
      },
    });
    const empty = { currency: '', input: '', output: '', cacheRead: '', cacheWrite: '' };
    expect(pricesFromForm(stored, empty)).toEqual({ ok: true, prices: null });
    expect(pricesFromForm(stored, { ...priceForm(stored), output: 'x' })).toEqual({
      ok: false,
      field: 'output',
    });
    expect(pricesFromForm(stored, { ...priceForm(stored), currency: '' })).toEqual({
      ok: false,
      field: 'currency',
    });
  });
});

describe('fix round 1', () => {
  const stored = {
    currency: 'USD' as const,
    standard: {
      inputNanosPerMTok: 3_000_000_000,
      outputNanosPerMTok: 15_000_000_000,
      cacheReadNanosPerMTok: 300_000_000,
      cacheWriteNanosPerMTok: 3_750_000_000,
    },
    longPrompt: {
      aboveInputTokens: 200_000,
      card: {
        inputNanosPerMTok: 6_000_000_000,
        outputNanosPerMTok: 22_500_000_000,
        cacheReadNanosPerMTok: 600_000_000,
        cacheWriteNanosPerMTok: 7_500_000_000,
      },
    },
  };

  it('1: the record edit is built from its snapshot, stale stamp included', () => {
    // The editor opened on an empty record (stamp A); a probe then filled it (stamp B).
    const snap = recordSnapshot(view({ updatedAt: '2026-12-16T08:00:00.000Z' }));
    const edited = { ...snap.capabilities, contextLength: 1000 };
    const r = recordEditBody(snap, edited, priceForm(snap.prices));
    expect(r).toEqual({
      ok: true,
      body: { capabilities: edited, expectedUpdatedAt: '2026-12-16T08:00:00.000Z' },
    });
  });

  it('1: nothing changed sends nothing', () => {
    const snap = recordSnapshot(view({ prices: stored }));
    expect(recordEditBody(snap, snap.capabilities, priceForm(stored))).toEqual({
      ok: true,
      body: null,
    });
  });

  it('7: prices changed is decided on the nano figures, not the typed text', () => {
    const snap = recordSnapshot(view({ prices: stored }));
    const same = { ...priceForm(stored), input: '3.0', currency: 'usd' };
    expect(recordEditBody(snap, snap.capabilities, same)).toEqual({ ok: true, body: null });
    const moved = { ...priceForm(stored), input: '4' };
    const r = recordEditBody(snap, snap.capabilities, moved);
    expect(r.ok && r.body?.prices?.standard.inputNanosPerMTok).toBe(4_000_000_000);
  });

  it('9: the long-prompt card is kept when the standard prices are edited', () => {
    const r = pricesFromForm(stored, { ...priceForm(stored), output: '16' });
    expect(r.ok && r.prices?.longPrompt).toEqual(stored.longPrompt);
  });

  it('2: an answer replaces the entry; one switched on or removed leaves the list to fix', () => {
    const a = view({ id: 1, disabledAt: 'x', updatedAt: 'A' });
    const b = view({ id: 2, disabledAt: 'x' });
    const fresh = { ...a, updatedAt: 'B' };
    expect(afterFix([a, b], 1, fresh)).toEqual([fresh, b]);
    expect(afterFix([a, b], 1, { ...a, disabledAt: null })).toEqual([b]);
    expect(afterFix([a, b], 2, null)).toEqual([a]);
  });

  it('4: entering the key again sends it trimmed with the stamp, never an empty key', () => {
    const row = view({ updatedAt: 'S' });
    expect(rekeyBody(row, ` ${KEY}\n`)).toEqual({ key: KEY, expectedUpdatedAt: 'S' });
    expect(rekeyBody(row, '')).toBeNull();
    expect(rekeyBody(row, '  \n')).toBeNull();
  });

  it('6: the key is trimmed when a body is built', () => {
    expect(createBody(openai, `${KEY}\n`).key).toBe(KEY);
    expect(createBody(openai, ' \n')).not.toHaveProperty('key');
    expect(wizardBodies(claude, ` ${KEY} `).every((b) => b.key === KEY)).toBe(true);
    const plan = retryPlan(view(), claude, `${KEY}\r\n`);
    expect(plan.kind === 'patch' && plan.body.key).toBe(KEY);
    expect(retryPlan(view(), claude, '  ')).toEqual({ kind: 'probe' });
  });

  it('8: a role fixed leaves the other role named as missing', () => {
    expect(stillMissing(['planner', 'judge'], 'planner')).toEqual(['judge']);
    expect(missingSaid(['judge'])).toEqual([
      { kind: 'warn', text: t.llm.missingRoles(word(t.llm.role, 'judge')), code: null },
    ]);
    expect(missingSaid([])).toEqual([]);
  });

  it('9: decimalToNanos refuses a figure past the safe-integer bound', () => {
    expect(decimalToNanos('9007199.254740991')).toBe(9_007_199_254_740_991);
    expect(decimalToNanos('9007199.254740992')).toBeUndefined();
  });

  it('9: a field word is used only for an own field, not an inherited name', () => {
    const said = refusalSaid({ status: 400, code: 'invalid', message: 'm', fields: ['toString'] });
    expect(said.text).toBe(`${word(t.llm.refusal, 'invalid')} ${t.llm.serverSays('m')}`);
    const odd = refusalSaid({ status: 400, code: 'constructor', message: 'm', fields: [] });
    expect(odd).toEqual({ kind: 'error', text: t.llm.refusalUnknown, code: 'constructor' });
  });

  it('9: a retry after the role or the wire changed sends that field', () => {
    const row = view({ wire: 'chat_completions', baseUrl: 'https://a.example/v1', model: 'm' });
    const same: FormInput = {
      wire: 'chat_completions',
      baseUrl: 'https://a.example/v1',
      model: 'm',
      role: 'judge',
    };
    const roleMoved = retryPlan(row, { ...same, role: 'planner' }, '');
    expect(roleMoved.kind === 'patch' && roleMoved.body.role).toBe('planner');
    const wireMoved = retryPlan(row, { ...same, wire: 'anthropic_messages' }, '');
    expect(wireMoved.kind === 'patch' && wireMoved.body.wire).toBe('anthropic_messages');
  });

  it('9: a refused role is listed as missing', () => {
    const refusal = { status: 400, code: 'invalid', message: 'm', fields: ['key'] };
    const s = wizardSummary([
      { role: 'planner', result: { endpoint: view({ role: 'planner' }), probe: okProbe } },
      { role: 'judge', refusal },
    ]);
    expect(s.missing).toEqual(['judge']);
    expect(s.said.at(-1)?.text).toBe(t.llm.missingRoles(word(t.llm.role, 'judge')));
  });
});

describe('fix round 2', () => {
  it('L1: the model list body is the trimmed key, null when empty', () => {
    expect(modelsBody(`${KEY} `)).toEqual({ key: KEY });
    expect(modelsBody(` ${KEY}`)).toEqual({ key: KEY });
    expect(modelsBody('')).toBeNull();
    expect(modelsBody(' \n\t')).toBeNull();
  });

  it('L2: entering the key again does not switch the endpoint on or off', () => {
    const body = rekeyBody(view({ updatedAt: 'S' }), KEY);
    expect(body).toEqual({ key: KEY, expectedUpdatedAt: 'S' });
    expect(body).not.toHaveProperty('enable');
  });

  it('L4: a row action replaces the row and its try-again entry alike', () => {
    const a = view({ id: 1, disabledAt: 'x', updatedAt: 'A' });
    const b = view({ id: 2 });
    const fresh = { ...a, updatedAt: 'B' };
    expect(afterRowAction({ endpoints: [a, b], toFix: [a] }, 1, fresh)).toEqual({
      endpoints: [fresh, b],
      toFix: [fresh],
    });
    const on = { ...a, disabledAt: null, updatedAt: 'C' };
    expect(afterRowAction({ endpoints: [a, b], toFix: [a] }, 1, on)).toEqual({
      endpoints: [on, b],
      toFix: [],
    });
    expect(afterRowAction({ endpoints: [a, b], toFix: [a] }, 1, null)).toEqual({
      endpoints: [b],
      toFix: [],
    });
  });

  it('L5a: the snapshot takes updatedAt, not createdAt', () => {
    const e = view({
      createdAt: '2026-12-16T07:00:00.000Z',
      updatedAt: '2026-12-16T08:30:00.000Z',
    });
    expect(recordSnapshot(e).updatedAt).toBe('2026-12-16T08:30:00.000Z');
    const r = recordEditBody(
      recordSnapshot(e),
      { ...e.capabilities, contextLength: 5 },
      priceForm(e.prices),
    );
    expect(r.ok && r.body?.expectedUpdatedAt).toBe('2026-12-16T08:30:00.000Z');
  });

  it('L5b: a price-only edit sends no capabilities', () => {
    const e = view({ updatedAt: 'S' });
    const snap = recordSnapshot(e);
    const form = { currency: 'USD', input: '1', output: '', cacheRead: '', cacheWrite: '' };
    const r = recordEditBody(snap, { ...snap.capabilities }, form);
    expect(r.ok && r.body !== null).toBe(true);
    expect(r.ok && r.body).not.toHaveProperty('capabilities');
    expect(r.ok && r.body?.prices?.standard.inputNanosPerMTok).toBe(1_000_000_000);
  });

  it('L3: an edit is dropped only when the record moved under it', () => {
    expect(editLost('A', 'B', true)).toBe(true);
    expect(editLost('A', 'B', false)).toBe(false);
    expect(editLost('A', 'A', true)).toBe(false);
  });
});

describe('fix round 3', () => {
  const a = view({ id: 1, updatedAt: 'A0' });
  const b = view({ id: 2, updatedAt: 'B0' });
  const a1 = { ...a, updatedAt: 'A1' };
  const bOff = { ...b, disabledAt: 'x', updatedAt: 'B1' };

  it("M1 (a): A's slow answer applied after B was switched off keeps B's change", () => {
    const afterB = replaceOrDrop([a, b], 2, bOff);
    expect(replaceOrDrop(afterB, 1, a1)).toEqual([a1, bOff]);
    // The other order gives the same list.
    expect(replaceOrDrop(replaceOrDrop([a, b], 1, a1), 2, bOff)).toEqual([a1, bOff]);
  });

  it("M1 (b): A's slow answer applied after B was removed does not bring B back", () => {
    const afterB = replaceOrDrop([a, b], 2, null);
    expect(replaceOrDrop(afterB, 1, a1)).toEqual([a1]);
    expect(replaceOrDrop(replaceOrDrop([a, b], 1, a1), 2, null)).toEqual([a1]);
  });

  it('M1 (c): an answer for a row leaves a row added meanwhile', () => {
    const c = view({ id: 3 });
    expect(replaceOrDrop([a, b, c], 1, a1)).toEqual([a1, b, c]);
  });

  const key = (over: Partial<EndpointView>, probe: UpdateResult['probe'], applied: boolean) =>
    rekeySaid({ endpoint: view(over), probe, applied });

  it('L1: a re-key says what happened, in the four outcomes', () => {
    expect(key({ disabledAt: null }, okProbe, true)).toEqual([
      { kind: 'ok', text: t.llm.keyReplaced, code: null },
    ]);
    expect(key({ disabledAt: 'x' }, okProbe, true)).toEqual([
      { kind: 'ok', text: t.llm.keyReplacedStillOff, code: null },
    ]);
    for (const over of [{ disabledAt: null }, { disabledAt: 'x' }]) {
      expect(key(over, failedProbe('unauthenticated'), false)).toEqual([
        {
          kind: 'error',
          text: t.llm.notApplied(word(t.llm.probeFailure, 'unauthenticated')),
          code: null,
        },
      ]);
    }
  });

  it('L1: incomplete prices after a re-key are still said', () => {
    const probe = { ...okProbe, prices: { incomplete: true, note: null } };
    expect(key({}, probe, true).map((s) => s.text)).toEqual([
      t.llm.keyReplaced,
      t.llm.pricesIncompleteNow,
    ]);
  });

  it('L2: toggling the editor forgets typed edits, so a fresh editor says nothing was lost', () => {
    const toggled = toggleEditor({ editing: true, editedAt: 'A0' });
    expect(toggled).toEqual({ editing: false, editedAt: null });
    expect(toggleEditor(toggled)).toEqual({ editing: true, editedAt: null });
    const e = toggleEditor(toggled);
    expect(editLost(e.editedAt ?? '', 'A1', e.editedAt !== null)).toBe(false);
  });
});
