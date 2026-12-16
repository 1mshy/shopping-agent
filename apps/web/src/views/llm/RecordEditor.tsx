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
  pricesFromForm,
  refusalSaid,
  type Said,
  toRefusal,
} from '../../llm/endpoints.ts';
import { t, worded } from '../../strings.ts';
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
  onSaved,
}: {
  endpoint: EndpointView;
  onSaved: (next: EndpointView, said: readonly Said[]) => void;
}) {
  const [caps, setCaps] = useState<EndpointCapabilities>(endpoint.capabilities);
  const [numbers, setNumbers] = useState<Record<string, string>>(() =>
    Object.fromEntries(NUMBERS.map((k) => [k, endpoint.capabilities[k]?.toString() ?? ''])),
  );
  const [prices, setPrices] = useState<PriceForm>(() => priceForm(endpoint.prices));
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<readonly Said[]>([]);
  const prefix = `llm-record-${endpoint.id}`;

  async function save(e: FormEvent) {
    e.preventDefault();
    const p = pricesFromForm(endpoint.prices, prices);
    if (!p.ok) {
      const name = PRICE_FIELDS.find(([k]) => k === p.field)?.[1] ?? p.field;
      return setSaid([{ kind: 'error', text: l.priceBad(name), code: null }]);
    }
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
    // Only what was changed is sent: a price edit marks the prices as set by hand.
    const pricesChanged = JSON.stringify(prices) !== JSON.stringify(priceForm(endpoint.prices));
    const capsChanged = JSON.stringify(capabilities) !== JSON.stringify(endpoint.capabilities);
    if (!pricesChanged && !capsChanged) {
      return setSaid([{ kind: 'warn', text: l.nothingChanged, code: null }]);
    }
    setBusy(true);
    setSaid([]);
    try {
      const r = await request<{ endpoint: EndpointView }>(
        'PUT',
        `/llm/endpoints/${endpoint.id}/record`,
        {
          ...(capsChanged ? { capabilities } : {}),
          ...(pricesChanged ? { prices: p.prices } : {}),
          expectedUpdatedAt: endpoint.updatedAt,
        },
      );
      onSaved(r.endpoint, [{ kind: 'ok', text: l.recordSaved, code: null }]);
    } catch (err) {
      setSaid([refusalSaid(toRefusal(err))]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="card llm-record">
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
            onChange={(e) => setPrices((f) => ({ ...f, [k]: e.target.value }))}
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
            onChange={(e) => setNumbers((n) => ({ ...n, [k]: e.target.value }))}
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
                onChange={(e) => setCaps((c) => ({ ...c, [k]: e.target.value }))}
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
        <button type="submit" className="primary" disabled={busy}>
          {busy ? t.saving : t.save}
        </button>
      </div>
    </form>
  );
}
