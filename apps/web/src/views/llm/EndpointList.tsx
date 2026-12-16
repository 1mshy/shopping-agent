// Settings → AI models (S§5.12 Settings, S§5.7 "Endpoint service"; P2-7b): every endpoint with
// its role, model, connection type, whether it is on, holds a key, is paused by its breaker, has
// incomplete prices, and its last test in words; add (the wizard's form, any role), switch on or
// off, test again, remove, confirm incomplete prices, and edit the capability record and the prices
// by hand (RecordEditor.tsx).
import { useCallback, useEffect, useState } from 'react';
import { request } from '../../http.ts';
import {
  afterFix,
  type EndpointView,
  editLost,
  endpointRow,
  probeSaid,
  type RoleOutcome,
  refusalSaid,
  replaceOrDrop,
  type Said,
  type SaveResult,
  toggleEditor,
  toRefusal,
  wizardSummary,
} from '../../llm/endpoints.ts';
import { t } from '../../strings.ts';
import { formatTime, WordedText } from '../../ui.tsx';
import { EndpointForm, FixEndpoint, RekeyForm, SaidList } from './EndpointForm.tsx';
import { RecordEditor } from './RecordEditor.tsx';

const l = t.llm;

function Row({
  endpoint,
  changed,
}: {
  endpoint: EndpointView;
  changed: (next: EndpointView | null) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<readonly Said[]>([]);
  const [editing, setEditing] = useState(false);
  const [rekeying, setRekeying] = useState(false);
  /** The `updatedAt` of the record the editor held typed edits on, if any. */
  const [editedAt, setEditedAt] = useState<string | null>(null);
  const row = endpointRow(endpoint, Date.now(), (iso) => formatTime(iso));
  const path = `/llm/endpoints/${endpoint.id}`;

  async function act(label: string, work: () => Promise<void>) {
    setBusy(label);
    setSaid([]);
    try {
      await work();
    } catch (err) {
      setSaid([refusalSaid(toRefusal(err))]);
    } finally {
      setBusy(null);
    }
  }

  const toggle = () =>
    act(t.saving, async () => {
      const r = await request<{ endpoint: EndpointView }>(
        'POST',
        `${path}/${row.on ? 'disable' : 'enable'}`,
        {},
      );
      changed(r.endpoint);
    });
  const probe = () =>
    act(l.probing, async () => {
      const r = await request<SaveResult>('POST', `${path}/probe`, {});
      setSaid(probeSaid(r));
      changed(r.endpoint);
    });
  const confirmPrices = () =>
    act(t.saving, async () => {
      const r = await request<{ endpoint: EndpointView }>('PUT', `${path}/record`, {
        prices: endpoint.prices,
        expectedUpdatedAt: endpoint.updatedAt,
      });
      setSaid([{ kind: 'ok', text: l.pricesConfirmed, code: null }]);
      changed(r.endpoint);
    });
  const remove = () => {
    if (!window.confirm(l.confirmRemove(endpoint.name))) return;
    void act(t.saving, async () => {
      await request('DELETE', path, {});
      changed(null);
    });
  };

  return (
    <li className="card llm-row">
      <p>
        <strong>{row.name}</strong> · <WordedText value={row.role} /> · {row.state}
      </p>
      <dl className="facts">
        <dt>{l.modelLabel}</dt>
        <dd>{row.model}</dd>
        <dt>{l.chooseWire}</dt>
        <dd>
          <WordedText value={row.wire} />
        </dd>
        <dt>{l.keyLabel}</dt>
        <dd>{row.key}</dd>
      </dl>
      <p className="muted">
        <WordedText value={row.lastProbe} />
      </p>
      {row.context !== null && <p className="muted">{row.context}</p>}
      <p className="muted">{row.prices}</p>
      {row.warnings.map((w) => (
        <p key={w} className="msg warn">
          {w}
        </p>
      ))}
      <SaidList said={said} />
      {busy !== null && <p className="muted">{busy}</p>}
      <div className="actions">
        <button type="button" disabled={busy !== null} onClick={toggle}>
          {row.on ? l.switchOff : l.switchOn}
        </button>
        <button type="button" disabled={busy !== null} onClick={probe}>
          {l.probeAgain}
        </button>
        {endpoint.recordMeta?.prices.incomplete === true && endpoint.prices !== null && (
          <button type="button" disabled={busy !== null} onClick={confirmPrices}>
            {l.confirmPrices}
          </button>
        )}
        <button
          type="button"
          aria-expanded={editing}
          disabled={busy !== null}
          onClick={() => {
            const next = toggleEditor({ editing, editedAt });
            setEditing(next.editing);
            setEditedAt(next.editedAt);
          }}
        >
          {l.editRecord}
        </button>
        <button
          type="button"
          aria-expanded={rekeying}
          disabled={busy !== null}
          onClick={() => setRekeying((v) => !v)}
        >
          {l.rekey}
        </button>
        <button type="button" disabled={busy !== null} onClick={remove}>
          {l.remove}
        </button>
      </div>
      {rekeying && (
        <RekeyForm
          endpoint={endpoint}
          onDone={(next, lines) => {
            setSaid(lines);
            setRekeying(false);
            changed(next);
          }}
        />
      )}
      {editing && editLost(editedAt ?? '', endpoint.updatedAt, editedAt !== null) && (
        <p className="msg warn">{l.editDropped}</p>
      )}
      {editing && (
        <RecordEditor
          key={endpoint.updatedAt}
          endpoint={endpoint}
          onSaved={(next, lines) => {
            setSaid(lines);
            setEditing(false);
            setEditedAt(null);
            changed(next);
          }}
          onEdit={setEditedAt}
          onConflict={(fresh) => {
            setEditedAt(null);
            setSaid([{ kind: 'warn', text: l.changedMeanwhile, code: null }]);
            if (fresh !== null) changed(fresh);
          }}
        />
      )}
    </li>
  );
}

export function EndpointList() {
  const [endpoints, setEndpoints] = useState<readonly EndpointView[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [said, setSaid] = useState<readonly Said[]>([]);
  const [toFix, setToFix] = useState<readonly EndpointView[]>([]);

  const load = useCallback(async () => {
    try {
      const r = await request<{ endpoints: EndpointView[] }>('GET', '/llm/endpoints');
      setEndpoints(r.endpoints);
    } catch (err) {
      setSaid([refusalSaid(toRefusal(err))]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function changed(id: number, next: EndpointView | null) {
    // The row and its try-again entry alike, so a later PATCH carries the fresh stamp.
    // Functional updates: a row's answer arrives after an await, and is applied to the lists as
    // they are then (another row may have changed, been removed or added meanwhile).
    setEndpoints((rows) => replaceOrDrop(rows ?? [], id, next));
    setToFix((rows) => afterFix(rows, id, next));
  }

  function saved(outcomes: RoleOutcome[]) {
    const s = wizardSummary(outcomes);
    setSaid(s.said);
    setToFix(s.toFix);
    if (s.toFix.length === 0) setAdding(false);
    void load();
  }

  const anyOn = endpoints?.some((e) => e.disabledAt === null) ?? false;
  return (
    <>
      <h2>{l.sectionTitle}</h2>
      {endpoints === null && said.length === 0 && <p className="muted">{t.loading}</p>}
      {endpoints !== null && !anyOn && <p className="muted">{l.noModel}</p>}
      <ul className="plain">
        {endpoints?.map((e) => (
          <Row key={e.id} endpoint={e} changed={(next) => changed(e.id, next)} />
        ))}
      </ul>
      <SaidList said={said} />
      {toFix.map((e) => (
        <FixEndpoint
          key={e.id}
          endpoint={e}
          onChanged={(next, lines) => {
            setSaid(lines);
            // The server's answer replaces the entry, so a later PATCH carries its fresh stamp.
            setToFix((rows) => afterFix(rows, e.id, next));
            void load();
          }}
        />
      ))}
      {endpoints !== null &&
        toFix.length === 0 &&
        (adding || !anyOn ? (
          <>
            <EndpointForm wizard={false} onSaved={saved} />
            {anyOn && (
              <button type="button" onClick={() => setAdding(false)}>
                {l.cancel}
              </button>
            )}
          </>
        ) : (
          <div className="actions">
            <button type="button" onClick={() => setAdding(true)}>
              {l.add}
            </button>
          </div>
        ))}
    </>
  );
}
