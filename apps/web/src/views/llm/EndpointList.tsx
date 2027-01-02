// Settings → AI models (S§5.12 Settings, S§5.7 "Endpoint service"; P2-7b): every endpoint with
// its role, model, connection type, whether it is on, holds a key, is paused by its breaker, has
// incomplete prices, and its last test in words; add (the wizard's form, any role), switch on or
// off, test again, remove, confirm incomplete prices, and edit the capability record and the prices
// by hand (RecordEditor.tsx).
import { useCallback, useEffect, useRef, useState } from 'react';
import { request } from '../../http.ts';
import {
  afterFix,
  type EndpointView,
  editLost,
  endpointName,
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
import { Button, formatTime, useFocusHeld, WordedText } from '../../ui.tsx';
import { EndpointForm, FixEndpoint, RekeyForm, SaidList } from './EndpointForm.tsx';
import { RecordEditor } from './RecordEditor.tsx';

const l = t.llm;

function Row({
  endpoint,
  name,
  changed,
}: {
  endpoint: EndpointView;
  /** What its buttons act on, for their accessible names. */
  name: string;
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
  // Each form goes with its save, back to the button that opened it. The editor is a new one when the
  // record changed under it, as by a switch or a test, and "Confirm these prices" goes once they are:
  // to the editor's button too.
  const editor = useRef<HTMLButtonElement>(null);
  const rekeyer = useRef<HTMLButtonElement>(null);
  const holdAtEditor = useFocusHeld(editor);
  const holdAtRekeyer = useFocusHeld(rekeyer);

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
      holdAtEditor();
      changed(r.endpoint);
    });
  const probe = () =>
    act(l.probing, async () => {
      const r = await request<SaveResult>('POST', `${path}/probe`, {});
      holdAtEditor();
      setSaid(probeSaid(r));
      changed(r.endpoint);
    });
  const confirmPrices = () =>
    act(t.saving, async () => {
      const r = await request<{ endpoint: EndpointView }>('PUT', `${path}/record`, {
        prices: endpoint.prices,
        expectedUpdatedAt: endpoint.updatedAt,
      });
      holdAtEditor();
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
        <Button closed={busy !== null} about={name} onClick={toggle}>
          {row.on ? l.switchOff : l.switchOn}
        </Button>
        <Button closed={busy !== null} about={name} onClick={probe}>
          {l.probeAgain}
        </Button>
        {endpoint.recordMeta?.prices.incomplete === true && endpoint.prices !== null && (
          <Button closed={busy !== null} about={name} onClick={confirmPrices}>
            {l.confirmPrices}
          </Button>
        )}
        <Button
          ref={editor}
          aria-expanded={editing}
          closed={busy !== null}
          about={name}
          onClick={() => {
            const next = toggleEditor({ editing, editedAt });
            setEditing(next.editing);
            setEditedAt(next.editedAt);
          }}
        >
          {l.editRecord}
        </Button>
        <Button
          ref={rekeyer}
          aria-expanded={rekeying}
          closed={busy !== null}
          about={name}
          onClick={() => setRekeying((v) => !v)}
        >
          {l.rekey}
        </Button>
        <Button closed={busy !== null} about={name} onClick={remove}>
          {l.remove}
        </Button>
      </div>
      {rekeying && (
        <RekeyForm
          endpoint={endpoint}
          name={name}
          onDone={(next, lines) => {
            holdAtRekeyer();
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
          name={name}
          onSaved={(next, lines) => {
            holdAtEditor();
            setSaid(lines);
            setEditing(false);
            setEditedAt(null);
            changed(next);
          }}
          onEdit={setEditedAt}
          onConflict={(fresh) => {
            holdAtEditor();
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
  /** `nth` counts them, so that the same sentence, as of a second removal, is announced again. */
  const [{ said, nth }, setAnswer] = useState<{ said: readonly Said[]; nth: number }>({
    said: [],
    nth: 0,
  });
  const say = useCallback(
    (lines: readonly Said[]) => setAnswer((was) => ({ said: lines, nth: was.nth + 1 })),
    [],
  );
  const [toFix, setToFix] = useState<readonly EndpointView[]>([]);
  // A row goes when it is removed, and a form with its save.
  const heading = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLDivElement>(null);
  const adder = useRef<HTMLButtonElement>(null);
  const hold = useFocusHeld(heading);
  const holdAtForm = useFocusHeld(form);
  const holdAtAdder = useFocusHeld(adder);

  const load = useCallback(
    async (before?: () => void) => {
      try {
        const r = await request<{ endpoints: EndpointView[] }>('GET', '/llm/endpoints');
        before?.();
        setEndpoints(r.endpoints);
      } catch (err) {
        say([refusalSaid(toRefusal(err))]);
      }
    },
    [say],
  );

  useEffect(() => {
    void load();
  }, [load]);

  function changed(id: number, next: EndpointView | null) {
    // The row and its try-again entry alike, so a later PATCH carries the fresh stamp.
    // Functional updates: a row's answer arrives after an await, and is applied to the lists as
    // they are then (another row may have changed, been removed or added meanwhile).
    if (next === null) {
      hold();
      say([{ kind: 'ok', text: l.removed, code: null }]);
    }
    setEndpoints((rows) => replaceOrDrop(rows ?? [], id, next));
    setToFix((rows) => afterFix(rows, id, next));
  }

  function saved(outcomes: RoleOutcome[]) {
    hold();
    const s = wizardSummary(outcomes);
    say(s.said);
    setToFix(s.toFix);
    if (s.toFix.length === 0) setAdding(false);
    // With no model switched on the form stays until the list has come, and goes with that.
    void load(anyOn ? undefined : hold);
  }

  const anyOn = endpoints?.some((e) => e.disabledAt === null) ?? false;
  return (
    <>
      <h2 ref={heading} tabIndex={-1}>
        {l.sectionTitle}
      </h2>
      {endpoints === null && said.length === 0 && <p className="muted">{t.loading}</p>}
      {endpoints !== null && !anyOn && <p className="muted">{l.noModel}</p>}
      <ul className="plain">
        {endpoints?.map((e) => (
          <Row
            key={e.id}
            endpoint={e}
            name={endpointName(e, endpoints)}
            changed={(next) => changed(e.id, next)}
          />
        ))}
      </ul>
      <SaidList said={said} nth={nth} />
      {toFix.map((e) => (
        <FixEndpoint
          key={e.id}
          endpoint={e}
          name={endpointName(e, endpoints ?? toFix)}
          onChanged={(next, lines) => {
            hold();
            say(lines);
            // The server's answer replaces the entry, so a later PATCH carries its fresh stamp.
            setToFix((rows) => afterFix(rows, e.id, next));
            void load();
          }}
        />
      ))}
      {endpoints !== null &&
        toFix.length === 0 &&
        (adding || !anyOn ? (
          // biome-ignore lint/a11y/useSemanticElements: the form in it has a fieldset of its own
          <div ref={form} tabIndex={-1} role="group" aria-label={l.add}>
            <EndpointForm wizard={false} onSaved={saved} />
            {anyOn && (
              <Button
                about={l.add}
                onClick={() => {
                  holdAtAdder();
                  setAdding(false);
                }}
              >
                {l.cancel}
              </Button>
            )}
          </div>
        ) : (
          <div className="actions">
            <Button
              ref={adder}
              onClick={() => {
                holdAtForm();
                setAdding(true);
              }}
            >
              {l.add}
            </Button>
          </div>
        ))}
    </>
  );
}
