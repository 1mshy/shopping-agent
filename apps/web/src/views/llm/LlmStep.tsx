// The first-run wizard's AI model step (S§5.12 step 3; P2-7b): it ends when a save leaves at
// least one role with a model that passed its test, or when the owner picks "No model yet". Both
// exits set `setup.llmStepDone`, so the step stays passed whatever later happens to the endpoints
// (searches with no model switched on run on rules only and say so).
import type { LlmEndpointRole } from '@agentic-dasher/shared';
import { useRef, useState } from 'react';
import { request } from '../../http.ts';
import {
  afterFix,
  type EndpointView,
  endpointName,
  missingSaid,
  type RoleOutcome,
  refusalSaid,
  type Said,
  stillMissing,
  toRefusal,
  wizardSummary,
} from '../../llm/endpoints.ts';
import { t } from '../../strings.ts';
import { Button, useFocusHeld } from '../../ui.tsx';
import { EndpointForm, FixEndpoint, SaidList } from './EndpointForm.tsx';

const l = t.llm;
const STEP_DONE = '/settings/setup.llmStepDone';

export function LlmStep({ onDone }: { onDone: () => void }) {
  const [said, setSaid] = useState<readonly Said[]>([]);
  /** Counts the answers of the forms to fix, so that the same sentence is announced again. */
  const [answers, setAnswers] = useState(0);
  const [passed, setPassed] = useState(false);
  const [missing, setMissing] = useState<readonly LlmEndpointRole[]>([]);
  const [toFix, setToFix] = useState<readonly EndpointView[]>([]);
  const [busy, setBusy] = useState(false);
  // A form goes with its save.
  const heading = useRef<HTMLHeadingElement>(null);
  const hold = useFocusHeld(heading);

  /** A passing save is one of the step's exits: remember it on the server. */
  async function markPassed() {
    setPassed(true);
    try {
      await request('PUT', STEP_DONE, { value: true });
    } catch (err) {
      setSaid((lines) => [...lines, refusalSaid(toRefusal(err))]);
    }
  }

  function saved(outcomes: RoleOutcome[]) {
    hold();
    const s = wizardSummary(outcomes);
    // The line naming the roles without a model is kept in its own state (shown below).
    const named = new Set(missingSaid(s.missing).map((x) => x.text));
    setSaid(s.said.filter((x) => !named.has(x.text)));
    setMissing(s.missing);
    setToFix((rows) => [...rows, ...s.toFix]);
    if (s.passed) void markPassed();
  }

  function changed(id: number, next: EndpointView | null, lines: readonly Said[]) {
    hold();
    setSaid(lines);
    setAnswers((n) => n + 1);
    setToFix((rows) => afterFix(rows, id, next));
    if (next !== null && next.disabledAt === null) {
      setMissing((m) => stillMissing(m, next.role));
      void markPassed();
    }
  }

  async function skip() {
    setBusy(true);
    try {
      await request('PUT', STEP_DONE, { value: true });
      onDone();
    } catch (err) {
      setSaid([refusalSaid(toRefusal(err))]);
      setBusy(false);
    }
  }

  return (
    <section>
      <h1 ref={heading} tabIndex={-1}>
        {l.stepTitle}
      </h1>
      <p>{l.stepIntro}</p>
      <SaidList said={passed ? [...said, ...missingSaid(missing)] : said} nth={answers} />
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
          name={endpointName(e, toFix)}
          onChanged={(next, lines) => changed(e.id, next, lines)}
        />
      ))}
      {!passed && (
        <div className="actions">
          <Button closed={busy} onClick={skip}>
            {busy ? l.skipping : l.skip}
          </Button>
        </div>
      )}
    </section>
  );
}
