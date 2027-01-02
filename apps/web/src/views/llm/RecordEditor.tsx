// Editing an endpoint's capability record and prices by hand (S§5.7 "Endpoint service", PUT
// /api/llm/endpoints/:id/record; P2-7b). Prices are typed as decimals and sent as the integer
// nano-units the record holds, the point moved by text; the long-prompt card, the speed and the
// reasoning levels are kept as stored. The server validates the whole record and says what it
// refused.
import {
  CAPABILITY_FLAG_VALUES,
  type EndpointCapabilities,
  MAX_TOKENS_FIELDS,
  REASONING_OFF_SWITCHES,
  THINKING_FORMATS,
} from '@agentic-dasher/shared';
import { type FormEvent, useState } from 'react';
import { request } from '../../http.ts';
import {
  type EndpointView,
  type PriceForm,
  priceForm,
  recordEditBody,
  recordSnapshot,
  refusalSaid,
  type Said,
  toRefusal,
} from '../../llm/endpoints.ts';
import { t, worded } from '../../strings.ts';
import { Button, Form } from '../../ui.tsx';
import { SaidList } from './EndpointForm.tsx';

const l = t.llm;

const CHOICES: Readonly<Record<string, readonly string[]>> = {
  maxTokensField: MAX_TOKENS_FIELDS,
  thinkingFormat: THINKING_FORMATS,
  reasoningOffSwitch: REASONING_OFF_SWITCHES,
};
const NUMBERS = ['contextLength', 'maxOutputTokens'] as const;
/** Kept as stored: not offered in the form. */
const KEPT = new Set(['outputTokensPerSecond', 'effortLevels']);

const PRICE_FIELDS: readonly [keyof PriceForm, string][] = [
  ['currency', l.currencyLabel],
  ['input', l.priceInput],
  ['output', l.priceOutput],
  ['cacheRead', l.priceCacheRead],
  ['cacheWrite', l.priceCacheWrite],
];

const label = (key: string) => worded(l.capability, key, key).text;

export function RecordEditor({
  endpoint,
  name,
  onSaved,
  onConflict,
  onEdit,
}: {
  endpoint: EndpointView;
  /** What its Save acts on, for the button's accessible name. */
  name: string;
  onSaved: (next: EndpointView, said: readonly Said[]) => void;
  /** The endpoint changed meanwhile: the caller shows the fresh one (this editor remounts). */
  onConflict: (fresh: EndpointView | null) => void;
  /** Something was typed into the editor opened on the record of this `updatedAt`. */
  onEdit: (openedAt: string) => void;
}) {
  // One snapshot: the form and the stamp it is sent with are read together, at mount. The
  // caller keys this editor by the endpoint's `updatedAt`, so a change under it remounts it.
  const [snap] = useState(() => recordSnapshot(endpoint));
  const [caps, setCaps] = useState<EndpointCapabilities>(snap.capabilities);
  const [numbers, setNumbers] = useState<Record<string, string>>(() =>
    Object.fromEntries(NUMBERS.map((k) => [k, snap.capabilities[k]?.toString() ?? ''])),
  );
  const [prices, setPrices] = useState<PriceForm>(() => priceForm(snap.prices));
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<readonly Said[]>([]);
  const prefix = `llm-record-${endpoint.id}`;

  async function save(e: FormEvent) {
    e.preventDefault();
    const capabilities: Record<string, unknown> = { ...caps };
    for (const k of NUMBERS) {
      const text = (numbers[k] ?? '').trim();
      if (text === '') {
        capabilities[k] = null;
        continue;
      }
      if (!/^[1-9][0-9]{0,15}$/.test(text) || !Number.isSafeInteger(Number(text))) {
        return setSaid([{ kind: 'error', text: l.numberBad(label(k)), code: null }]);
      }
      capabilities[k] = Number(text);
    }
    const built = recordEditBody(snap, capabilities, prices);
    if (!built.ok) {
      const name = PRICE_FIELDS.find(([k]) => k === built.field)?.[1] ?? built.field;
      return setSaid([{ kind: 'error', text: l.priceBad(name), code: null }]);
    }
    if (built.body === null) {
      return setSaid([{ kind: 'warn', text: l.nothingChanged, code: null }]);
    }
    setBusy(true);
    setSaid([]);
    try {
      const r = await request<{ endpoint: EndpointView }>(
        'PUT',
        `/llm/endpoints/${endpoint.id}/record`,
        built.body,
      );
      onSaved(r.endpoint, [{ kind: 'ok', text: l.recordSaved, code: null }]);
    } catch (err) {
      const refusal = toRefusal(err);
      if (refusal.status === 409) {
        // Read it again and show the fresh values; no retry on the stale stamp.
        const fresh = await request<{ endpoint: EndpointView }>(
          'GET',
          `/llm/endpoints/${endpoint.id}`,
        ).catch(() => null);
        return onConflict(fresh?.endpoint ?? null);
      }
      setSaid([refusalSaid(refusal)]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Form onSubmit={save} className="card llm-record">
      <h3>{l.pricesTitle}</h3>
      <p className="muted">{l.pricesHelp}</p>
      {PRICE_FIELDS.map(([k, name]) => (
        <div key={k}>
          <label htmlFor={`${prefix}-${k}`}>{name}</label>
          <input
            id={`${prefix}-${k}`}
            value={prices[k]}
            inputMode={k === 'currency' ? 'text' : 'decimal'}
            maxLength={k === 'currency' ? 3 : 20}
            onChange={(e) => {
              onEdit(snap.updatedAt);
              setPrices((f) => ({ ...f, [k]: e.target.value }));
            }}
          />
        </div>
      ))}
      <h3>{l.capabilitiesTitle}</h3>
      <p className="muted">{l.capabilitiesHelp}</p>
      {NUMBERS.map((k) => (
        <div key={k}>
          <label htmlFor={`${prefix}-${k}`}>{label(k)}</label>
          <input
            id={`${prefix}-${k}`}
            value={numbers[k] ?? ''}
            inputMode="numeric"
            maxLength={16}
            onChange={(e) => {
              onEdit(snap.updatedAt);
              setNumbers((n) => ({ ...n, [k]: e.target.value }));
            }}
          />
        </div>
      ))}
      {Object.entries(caps)
        .filter(([k]) => !KEPT.has(k) && !(NUMBERS as readonly string[]).includes(k))
        .map(([k, v]) => {
          const options = CHOICES[k] ?? CAPABILITY_FLAG_VALUES;
          const flag = CHOICES[k] === undefined;
          return (
            <div key={k}>
              <label htmlFor={`${prefix}-${k}`}>{label(k)}</label>
              <select
                id={`${prefix}-${k}`}
                value={String(v)}
                onChange={(e) => {
                  onEdit(snap.updatedAt);
                  setCaps((c) => ({ ...c, [k]: e.target.value }));
                }}
              >
                {options.map((o) => (
                  <option key={o} value={o}>
                    {flag ? worded(l.flag, o, o).text : o}
                  </option>
                ))}
              </select>
            </div>
          );
        })}
      <p className="muted">{l.keptAsStored}</p>
      <SaidList said={said} />
      <div className="actions">
        <Button type="submit" className="primary" closed={busy} about={name}>
          {busy ? t.saving : t.save}
        </Button>
      </div>
    </Form>
  );
}
