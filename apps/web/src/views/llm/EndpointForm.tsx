// The LLM endpoint form (S§5.12 wizard step 3 and Settings → AI models; P2-7b), and the "try
// again or remove" form of an endpoint saved switched off.
//
// The key lives only in its password input (uncontrolled: no React state holds it). It is read at
// submit into the request body, and the input is cleared once the request settles, success or
// failure. On the Anthropic choice the key stays in the input between listing the models and the
// save, which sends it once per role.
import { LLM_ENDPOINT_ROLES, type LlmEndpointRole } from '@agentic-dasher/shared';
import { type FormEvent, type RefObject, useRef, useState } from 'react';
import { request } from '../../http.ts';
import {
  createBody,
  type EndpointView,
  type FormInput,
  type FormWire,
  modelsBody,
  probeSaid,
  type RoleOutcome,
  refusalSaid,
  rekeyBody,
  rekeySaid,
  retryPlan,
  roleText,
  type Said,
  type SaveResult,
  toRefusal,
  type UpdateResult,
  updateSaid,
  wireText,
  wizardBodies,
} from '../../llm/endpoints.ts';
import { t } from '../../strings.ts';
import { Button, Form, WordedText } from '../../ui.tsx';

const l = t.llm;

/** Sentences in a live region that stays mounted while empty. */
export function SaidList({ said, nth = 0 }: { said: readonly Said[]; nth?: number }) {
  return (
    <div role="status" aria-live="polite">
      {said.map((s, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of sentences, replaced whole
        <p key={`${nth}-${i}`} className={`msg ${s.kind}`}>
          <WordedText value={{ text: s.text, code: s.code }} />
        </p>
      ))}
    </div>
  );
}

function takeKey(ref: RefObject<HTMLInputElement | null>): string {
  return ref.current?.value ?? '';
}

function clearKey(ref: RefObject<HTMLInputElement | null>): void {
  if (ref.current !== null) ref.current.value = '';
}

function KeyInput({
  id,
  label,
  help,
  inputRef,
  required,
  closed,
}: {
  id: string;
  label: string;
  help: string;
  inputRef: RefObject<HTMLInputElement | null>;
  required: boolean;
  /** A request runs: nothing can be typed, and a key sent by Enter keeps the focus here. */
  closed: boolean;
}) {
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        ref={inputRef}
        type="password"
        // "off" is ignored on a password input: "new-password" keeps the owner's login password
        // from being offered here, and the data attributes keep password managers away.
        autoComplete="new-password"
        data-1p-ignore
        data-lpignore="true"
        spellCheck={false}
        readOnly={closed}
        maxLength={1000}
        required={required}
        aria-describedby={`${id}-help`}
      />
      <p id={`${id}-help`} className="muted">
        {help}
      </p>
    </>
  );
}

interface ModelChoice {
  readonly id: string;
  readonly displayName: string;
}

/**
 * The add form. In the wizard it saves the model for both roles the search uses, one after the
 * other; in Settings it saves it for the role chosen.
 */
export function EndpointForm({
  wizard,
  onSaved,
}: {
  wizard: boolean;
  onSaved: (outcomes: RoleOutcome[]) => void;
}) {
  const keyRef = useRef<HTMLInputElement>(null);
  const [wire, setWire] = useState<FormWire | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [role, setRole] = useState<LlmEndpointRole>('planner');
  const [models, setModels] = useState<readonly ModelChoice[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<Said | null>(null);

  function choose(next: FormWire) {
    setWire(next);
    clearKey(keyRef);
    setModel('');
    setModels(null);
    setError(null);
  }

  async function listModels() {
    setError(null);
    setBusy(l.listingModels);
    try {
      const body = modelsBody(takeKey(keyRef));
      if (body === null) {
        setError({ kind: 'error', text: l.rekeyEmpty, code: null });
        return;
      }
      const res = await request<{ models: ModelChoice[] }>('POST', '/llm/models', body);
      setModels(res.models);
      setModel(res.models[0]?.id ?? '');
    } catch (err) {
      setModels(null);
      setError(refusalSaid(toRefusal(err)));
    } finally {
      setBusy(null);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (wire === null) return;
    setError(null);
    const input: FormInput = { wire, baseUrl, model, role };
    const outcomes: RoleOutcome[] = [];
    try {
      const bodies = wizard
        ? wizardBodies(input, takeKey(keyRef))
        : [createBody(input, takeKey(keyRef))];
      for (const [i, body] of bodies.entries()) {
        setBusy(l.savingRole(roleText(body.role).text, i + 1, bodies.length));
        try {
          const result = await request<SaveResult>('POST', '/llm/endpoints', body);
          outcomes.push({ role: body.role, result });
        } catch (err) {
          outcomes.push({ role: body.role, refusal: toRefusal(err) });
        }
      }
    } finally {
      clearKey(keyRef);
      setBusy(null);
    }
    if (wire === 'anthropic_messages') setModels(null);
    onSaved(outcomes);
  }

  const anthropic = wire === 'anthropic_messages';
  return (
    <Form onSubmit={submit} className="card llm-form">
      <fieldset>
        <legend>{l.chooseWire}</legend>
        {(['anthropic_messages', 'chat_completions'] as const).map((w) => (
          <label key={w} className="choice">
            <input
              type="radio"
              name="llm-wire"
              checked={wire === w}
              // The one chosen can have the focus, and is not changed by a press.
              disabled={busy !== null && wire !== w}
              onChange={() => choose(w)}
            />{' '}
            {wireText(w).text}
          </label>
        ))}
      </fieldset>
      {wire !== null && (
        <>
          {!wizard && (
            <>
              <label htmlFor="llm-role">{l.roleLabel}</label>
              <select
                id="llm-role"
                value={role}
                disabled={busy !== null}
                onChange={(e) => setRole(e.target.value as LlmEndpointRole)}
              >
                {LLM_ENDPOINT_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {roleText(r).text}
                  </option>
                ))}
              </select>
            </>
          )}
          {!anthropic && (
            <>
              <label htmlFor="llm-base-url">{l.baseUrlLabel}</label>
              <input
                id="llm-base-url"
                type="url"
                value={baseUrl}
                maxLength={2000}
                required
                aria-describedby="llm-base-url-help"
                onChange={(e) => setBaseUrl(e.target.value)}
              />
              <p id="llm-base-url-help" className="muted">
                {l.baseUrlHelp}
              </p>
            </>
          )}
          <KeyInput
            id="llm-key"
            label={anthropic ? l.keyLabel : l.keyOptionalLabel}
            help={l.keyHelp}
            inputRef={keyRef}
            required={anthropic}
            closed={busy !== null}
          />
          {anthropic ? (
            <>
              <div className="actions">
                <Button closed={busy !== null} onClick={listModels}>
                  {l.listModels}
                </Button>
              </div>
              {models !== null && models.length === 0 && <p className="muted">{l.noModels}</p>}
              {models !== null && models.length > 0 && (
                <>
                  <label htmlFor="llm-model">{l.pickModel}</label>
                  <select
                    id="llm-model"
                    value={model}
                    disabled={busy !== null}
                    onChange={(e) => setModel(e.target.value)}
                  >
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.displayName === m.id ? m.id : `${m.displayName} (${m.id})`}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </>
          ) : (
            <>
              <label htmlFor="llm-model-id">{l.modelIdLabel}</label>
              <input
                id="llm-model-id"
                value={model}
                maxLength={200}
                required
                onChange={(e) => setModel(e.target.value)}
              />
            </>
          )}
          {wizard && <p className="muted">{l.bothRoles}</p>}
          <SaidList said={error === null ? [] : [error]} />
          {busy !== null && (
            <p className="muted" role="status">
              {busy}
            </p>
          )}
          <div className="actions">
            <Button
              type="submit"
              className="primary"
              closed={busy !== null}
              // A save that settles empties the list of models.
              empty={model.trim() === '' || (anthropic && models === null)}
            >
              {l.save}
            </Button>
          </div>
        </>
      )}
    </Form>
  );
}

/**
 * An endpoint saved switched off (its probe failed): try again as an update of that row, or
 * remove it. The key input is needed only if the key was wrong or the address changed.
 */
export function FixEndpoint({
  endpoint,
  name,
  onChanged,
}: {
  endpoint: EndpointView;
  /** What its buttons act on, for their accessible names. */
  name: string;
  onChanged: (endpoint: EndpointView | null, said: readonly Said[]) => void;
}) {
  const keyRef = useRef<HTMLInputElement>(null);
  const [baseUrl, setBaseUrl] = useState(endpoint.baseUrl);
  const [model, setModel] = useState(endpoint.model);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<readonly Said[]>([]);
  const wire = endpoint.wire === 'anthropic_messages' ? 'anthropic_messages' : 'chat_completions';
  const prefix = `llm-fix-${endpoint.id}`;

  async function retry(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setSaid([]);
    try {
      const input: FormInput = { wire, baseUrl, model, role: endpoint.role };
      const plan = retryPlan(endpoint, input, takeKey(keyRef));
      if (plan.kind === 'patch') {
        const r = await request<UpdateResult>('PATCH', `/llm/endpoints/${endpoint.id}`, plan.body);
        report(r.endpoint, updateSaid(r));
      } else {
        const r = await request<SaveResult>('POST', `/llm/endpoints/${endpoint.id}/probe`, {});
        if (!r.probe.ok) return report(r.endpoint, probeSaid(r));
        const on = await request<{ endpoint: EndpointView }>(
          'POST',
          `/llm/endpoints/${endpoint.id}/enable`,
          {},
        );
        report(on.endpoint, [...probeSaid(r), { kind: 'ok', text: l.updatedOn, code: null }]);
      }
    } catch (err) {
      setSaid([refusalSaid(toRefusal(err))]);
    } finally {
      clearKey(keyRef);
      setBusy(false);
    }
  }

  function report(next: EndpointView, lines: readonly Said[]) {
    setSaid(lines);
    onChanged(next, lines);
  }

  async function remove() {
    if (!window.confirm(l.confirmRemove(endpoint.name))) return;
    setBusy(true);
    try {
      await request('DELETE', `/llm/endpoints/${endpoint.id}`, {});
      onChanged(null, [{ kind: 'ok', text: l.removed, code: null }]);
    } catch (err) {
      setSaid([refusalSaid(toRefusal(err))]);
      setBusy(false);
    }
  }

  return (
    <Form onSubmit={retry} className="card llm-fix">
      <p>
        <strong>{endpoint.name}</strong>
      </p>
      {wire === 'chat_completions' && (
        <>
          <label htmlFor={`${prefix}-base-url`}>{l.baseUrlLabel}</label>
          <input
            id={`${prefix}-base-url`}
            type="url"
            value={baseUrl}
            maxLength={2000}
            required
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </>
      )}
      <label htmlFor={`${prefix}-model`}>{l.modelIdLabel}</label>
      <input
        id={`${prefix}-model`}
        value={model}
        maxLength={200}
        required
        onChange={(e) => setModel(e.target.value)}
      />
      <KeyInput
        id={`${prefix}-key`}
        label={l.keyOptionalLabel}
        help={l.keyAgainHelp}
        inputRef={keyRef}
        required={false}
        closed={busy}
      />
      <SaidList said={said} />
      {busy && <p className="muted">{l.retrying}</p>}
      <div className="actions">
        <Button type="submit" className="primary" closed={busy} about={name}>
          {l.retry}
        </Button>
        <Button closed={busy} about={name} onClick={remove}>
          {l.remove}
        </Button>
      </div>
    </Form>
  );
}

/**
 * "Enter the key again" for an existing endpoint (an unreadable key, a wrong one): a PATCH of
 * the key alone, switching it on when its probe passes. An empty key is never sent.
 */
export function RekeyForm({
  endpoint,
  name,
  onDone,
}: {
  endpoint: EndpointView;
  /** What its button acts on, for the button's accessible name. */
  name: string;
  onDone: (next: EndpointView, said: readonly Said[]) => void;
}) {
  const keyRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<readonly Said[]>([]);

  async function save(e: FormEvent) {
    e.preventDefault();
    const body = rekeyBody(endpoint, takeKey(keyRef));
    if (body === null) return setSaid([{ kind: 'error', text: l.rekeyEmpty, code: null }]);
    setBusy(true);
    setSaid([]);
    try {
      const r = await request<UpdateResult>('PATCH', `/llm/endpoints/${endpoint.id}`, body);
      onDone(r.endpoint, rekeySaid(r));
    } catch (err) {
      setSaid([refusalSaid(toRefusal(err))]);
    } finally {
      clearKey(keyRef);
      setBusy(false);
    }
  }

  return (
    <Form onSubmit={save} className="card llm-rekey">
      <KeyInput
        id={`llm-rekey-${endpoint.id}`}
        label={l.keyLabel}
        help={l.keyHelp}
        inputRef={keyRef}
        required
        closed={busy}
      />
      <SaidList said={said} />
      <div className="actions">
        <Button type="submit" className="primary" closed={busy} about={name}>
          {busy ? l.retrying : l.rekeySave}
        </Button>
      </div>
    </Form>
  );
}
