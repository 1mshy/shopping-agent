// The first-run wizard's AI model step (S§5.12 step 3; P2-7b): it ends when a save leaves at
// least one role with a model that passed its test, or when the owner picks "No model yet"
// (the `setup.llmSkipped` setting; searches then run on rules only and say so).
import { useState } from 'react';
import { request } from '../../http.ts';
import {
  type EndpointView,
  type RoleOutcome,
  refusalSaid,
  type Said,
  toRefusal,
  wizardSummary,
} from '../../llm/endpoints.ts';
import { t } from '../../strings.ts';
import { EndpointForm, FixEndpoint, SaidList } from './EndpointForm.tsx';

const l = t.llm;

export function LlmStep({ onDone }: { onDone: () => void }) {
  const [said, setSaid] = useState<readonly Said[]>([]);
  const [passed, setPassed] = useState(false);
  const [toFix, setToFix] = useState<readonly EndpointView[]>([]);
  const [busy, setBusy] = useState(false);

  function saved(outcomes: RoleOutcome[]) {
    const s = wizardSummary(outcomes);
    setSaid(s.said);
    setPassed((p) => p || s.passed);
    setToFix((rows) => [...rows, ...s.toFix]);
  }

  function changed(id: number, next: EndpointView | null, lines: readonly Said[]) {
    setSaid(lines);
    if (next !== null && next.disabledAt === null) setPassed(true);
    setToFix((rows) =>
      next === null || next.disabledAt === null
        ? rows.filter((r) => r.id !== id)
        : rows.map((r) => (r.id === id ? next : r)),
    );
  }

  async function skip() {
    setBusy(true);
    try {
      await request('PUT', '/settings/setup.llmSkipped', { value: true });
      onDone();
    } catch (err) {
      setSaid([refusalSaid(toRefusal(err))]);
      setBusy(false);
    }
  }

  return (
    <section>
      <h1>{l.stepTitle}</h1>
      <p>{l.stepIntro}</p>
      <SaidList said={said} />
      {passed ? (
        <div className="actions">
          <button type="button" className="primary" onClick={onDone}>
            {l.continue}
          </button>
        </div>
      ) : (
        // While a saved-off endpoint waits to be fixed or removed, it is the form on screen.
        toFix.length === 0 && <EndpointForm wizard onSaved={saved} />
      )}
      {toFix.map((e) => (
        <FixEndpoint
          key={e.id}
          endpoint={e}
          onChanged={(next, lines) => changed(e.id, next, lines)}
        />
      ))}
      {!passed && (
        <div className="actions">
          <button type="button" disabled={busy} onClick={skip}>
            {busy ? l.skipping : l.skip}
          </button>
        </div>
      )}
    </section>
  );
}
