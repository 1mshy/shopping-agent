// How a live drill is run: its plan of units, what may refuse it, the run id's folder with its spend
// ledger, going on where an earlier invocation stopped, and the report. Only the orchestrator starts
// one (run.ts); the tests run this same code on a scripted server.
//
// A folder holds: manifest.json, spend.jsonl (ledger.ts, over both drills), and for each drill
// `<drill>.jsonl` (one line a setup or unit) and `<drill>-report.txt`. A unit that has a line is
// done, whatever it shows: nothing is run again until it passes.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendChecked, writeChecked } from '../../search/lib/secret.ts';
import { adapterChecks, adapterNotes, cardCheck, ofKind, ruleCheck } from './adapter-checks.ts';
import { cancelChecks, cancelNotes } from './cancel-checks.ts';
import { type Check, check, checkLines, gateOf, type Verdict, verdictText } from './checks.ts';
import { CAP_NANOS, CARD, openLedger } from './ledger.ts';
import {
  type CancelPlan,
  openSession,
  type Session,
  type SessionOptions,
  type SetupRecord,
  type UnitRecord,
} from './live.ts';
import { runIdProblem } from './record.ts';
import { addressOf, hostOf, networkOf } from './tap.ts';

export type LiveDrill = 'adapter' | 'cancel';
export const isLiveDrill = (drill: unknown): drill is LiveDrill =>
  drill === 'adapter' || drill === 'cancel';

export interface Unit {
  readonly key: string;
  /** Model calls it is expected to make, and what the ledger is expected to hold for them. */
  readonly calls: number;
  readonly nanos: number;
  readonly run: (session: Session) => Promise<UnitRecord>;
  /** What a cancel trial is meant to hit. */
  readonly cancels?: CancelPlan;
}

/** Too few to answer in: thinking or text is cut at once. */
const TRUNCATED_AT = 16;
export const CHAT_MESSAGES = [
  'Find me the best price for an Acme ZX100.',
  'Which shop is that at?',
  'Is that one new or used?',
  'What am I watching at the moment?',
  'What can you help me with?',
  'Thank you, that is all.',
] as const;

const times = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

/** What a unit is expected to cost, in nano-dollars, and why (README.md, "What they cost"). */
const EXPECTED = {
  probe: { calls: 8, nanos: 1_000_000 },
  search: { calls: 2, nanos: 700_000 },
  truncation: { calls: 1, nanos: 200_000 },
  chat: { calls: 16, nanos: 12_000_000 },
  // A cut request stays booked at its most.
  interpret: { calls: 1, nanos: 1_600_000 },
  judge: { calls: 2, nanos: 2_900_000 },
  chatCancel: { calls: 1, nanos: 2_000_000 },
} as const;
const ENDPOINTS = 3;

const cancelUnits = (n: number, plan: CancelPlan): Unit[] =>
  times(n).map((i) => {
    const key = `cancel-${plan.step}-${plan.when}#${i}`;
    const expected = plan.step === 'chat' ? EXPECTED.chatCancel : EXPECTED[plan.step];
    return { key, ...expected, cancels: plan, run: (s) => s.cancel(key, plan) };
  });

/** The plan of each drill (the orchestrator's rulings, 2026-12-22). */
export const UNITS: Readonly<Record<LiveDrill, readonly Unit[]>> = {
  adapter: [
    ...times(6).map((i): Unit => {
      const key = `search#${i}`;
      return { key, ...EXPECTED.search, run: (s) => s.search(key) };
    }),
    ...times(3).map((i): Unit => {
      const key = `truncation#${i}`;
      return { key, ...EXPECTED.truncation, run: (s) => s.truncation(key, TRUNCATED_AT) };
    }),
    { key: 'chat#1', ...EXPECTED.chat, run: (s) => s.chat('chat#1', CHAT_MESSAGES) },
  ],
  cancel: [
    ...cancelUnits(3, { step: 'interpret', when: 'before_headers' }),
    ...cancelUnits(3, { step: 'interpret', when: 'mid_stream' }),
    ...cancelUnits(5, { step: 'judge', when: 'before_headers' }),
    ...cancelUnits(5, { step: 'judge', when: 'mid_stream' }),
    ...cancelUnits(1, { step: 'chat', when: 'before_headers' }),
    ...cancelUnits(1, { step: 'chat', when: 'mid_stream' }),
  ],
};

/** Why a live drill may not start; null when it may. Holds no value of the environment. */
export function liveProblem(o: {
  readonly run: string | undefined;
  readonly model: string | undefined;
  readonly key: string | null;
  readonly commit: string | null;
  readonly ci: string | undefined;
}): string | null {
  if (o.ci) return 'a live drill is never part of CI';
  if (o.run === undefined) return 'a live drill needs --run <id>';
  const id = runIdProblem(o.run);
  if (id !== null) return id;
  if (o.model === undefined) return `a live drill needs --model, typed out: ${CARD.model}`;
  if (o.model !== CARD.model) return `the drill's price card is for ${CARD.model} only`;
  if (o.commit === null) return 'git did not say which commit this is';
  if (o.commit.endsWith('-dirty')) return 'the tree has uncommitted changes: commit them first';
  if (o.key === null) return 'CLAUDE_API_KEY is empty or unset';
  return null;
}

interface Unrecordable {
  readonly kind: 'unrecordable';
  readonly key: string;
  readonly at: string;
  readonly error: string;
}
type Line = SetupRecord | UnitRecord | Unrecordable;

/** The lines of a drill's file; a last line cut in half by a crash is left out, and said. */
export function readLines(file: string): { readonly lines: Line[]; readonly torn: boolean } {
  if (!existsSync(file)) return { lines: [], torn: false };
  const parts = readFileSync(file, 'utf8').split('\n');
  const torn = parts.pop() !== '';
  return { lines: parts.map((l) => JSON.parse(l) as Line), torn };
}

const usd = (nanos: number) => `USD ${(nanos / 1e9).toFixed(6)}`;
const spendFile = (dir: string) => join(dir, 'spend.jsonl');
const linesFile = (dir: string, drill: LiveDrill) => join(dir, `${drill}.jsonl`);
const doneKeys = (lines: readonly Line[]) => new Set(lines.map((l) => l.key));

/** The plan, printed: nothing is contacted and no key is read. */
export function dryRunText(drill: LiveDrill, outDir: string, runId: string | null): string {
  const dir = runId === null ? null : join(outDir, runId);
  const done = doneKeys(dir === null ? [] : readLines(linesFile(dir, drill)).lines);
  const left = UNITS[drill].filter((u) => !done.has(u.key));
  const setup = left.length === 0 ? 0 : ENDPOINTS;
  const sum = (of: 'calls' | 'nanos') =>
    left.reduce((t, u) => t + u[of], 0) + setup * EXPECTED.probe[of];
  const spent = dir === null ? 0 : openLedger(spendFile(dir), null).spentNanos();
  return [
    `Dry run of the ${drill} drill: nothing is contacted.`,
    `  setup: ${setup} endpoint probes, ${setup * EXPECTED.probe.calls} calls, ${usd(setup * EXPECTED.probe.nanos)}`,
    ...left.map((u) => `  ${u.key}: ${u.calls} calls, ${usd(u.nanos)}`),
    `  ${left.length} of ${UNITS[drill].length} units left; projected ${sum('calls')} model calls, ${usd(sum('nanos'))}`,
    `  the run id holds ${usd(spent)} of its cap of ${usd(CAP_NANOS)}, which both drills share`,
  ].join('\n');
}

export interface LiveOptions extends Omit<SessionOptions, 'ledger'> {
  readonly drill: LiveDrill;
  readonly outDir: string;
  readonly runId: string;
  readonly commit: string;
  readonly say: (line: string) => void;
  /** Asked before each unit. */
  readonly stop?: () => boolean;
  /** The drill's plan by default, and its cap; the tests give smaller ones. */
  readonly units?: readonly Unit[];
  readonly capNanos?: number;
}

export async function runLive(
  options: LiveOptions,
): Promise<{ readonly dir: string; readonly text: string; readonly verdict: Verdict }> {
  const { drill, runId, commit, model, keyText: key } = options;
  const units = options.units ?? UNITS[drill];
  const dir = join(options.outDir, runId);
  mkdirSync(dir, { recursive: true });
  // One at a time: two would each see money left that the other is spending.
  const lock = join(dir, 'running.lock');
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
  } catch {
    throw new Error(`another invocation is running (or died): see, then delete, ${lock}`);
  }
  try {
    const address = addressOf(options.baseUrl);
    bindSetup(dir, { runId, commit, model, address }, key);
    const file = linesFile(dir, drill);
    const { lines, torn } = readLines(file);
    if (torn) {
      writeChecked(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''), key);
      options.say('the last line was half-written: it is left out, and its unit runs again');
    }
    const ledger = openLedger(spendFile(dir), key, options.capNanos);
    const add = (line: Line) => {
      appendChecked(file, `${JSON.stringify(line)}\n`, key);
      lines.push(line);
    };
    const done = doneKeys(lines);
    const todo = units.filter((u) => !done.has(u.key));
    if (todo.length > 0) {
      const session = await openSession({ ...options, ledger });
      try {
        add(session.setup);
        for (const unit of todo) {
          if (options.stop?.() === true) {
            options.say('stopped');
            break;
          }
          if (ledger.leftNanos() < unit.nanos) {
            options.say(`stopped: ${usd(ledger.leftNanos())} of the cap is left`);
            break;
          }
          let line: Line;
          try {
            line = await unit.run(session);
          } catch (error) {
            const words = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown';
            const at = new Date().toISOString();
            line = { kind: 'unrecordable', key: unit.key, at, error: session.clean(words) };
          }
          if (ledger.refused()) {
            // What the cap cut shows nothing of the product, so it is no record of the unit.
            options.say(`stopped: the cap refused a request of ${unit.key}, which is not recorded`);
            break;
          }
          add(line);
          options.say(
            `${unit.key}: ${line.kind === 'unrecordable' ? line.error : `${'calls' in line ? line.calls.length : 0} calls`}; ${usd(ledger.spentNanos())} booked in all`,
          );
        }
      } finally {
        await session.close();
      }
    }
    const { text, verdict } = liveReport(drill, units, lines, address);
    const full = [
      text,
      `Money: ${usd(ledger.spentNanos())} booked for this run id over both drills, of ${usd(options.capNanos ?? CAP_NANOS)}; a cut request is booked at the most it can have cost`,
      `Commit ${commit}, model ${model}`,
    ].join('\n');
    writeChecked(join(dir, `${drill}-report.txt`), `${full}\n`, key);
    return { dir, text: full, verdict };
  } finally {
    rmSync(lock, { force: true });
  }
}

/** A run id is one commit, one model and one address: a later invocation on another is refused. */
function bindSetup(
  dir: string,
  now: Readonly<Record<'runId' | 'commit' | 'model' | 'address', string>>,
  key: string,
): void {
  const file = join(dir, 'manifest.json');
  if (existsSync(file)) {
    const was = JSON.parse(readFileSync(file, 'utf8')) as typeof now;
    const other = (['commit', 'model', 'address'] as const).find((k) => was[k] !== now[k]);
    if (other !== undefined) {
      throw new Error(
        `run id ${now.runId} was started on another ${other}: use a new one, which has a cap of its own`,
      );
    }
    return;
  }
  const manifest = {
    ...now,
    createdAt: new Date().toISOString(),
    node: process.version,
    capNanos: CAP_NANOS,
    card: CARD,
  };
  writeChecked(file, `${JSON.stringify(manifest, null, 2)}\n`, key);
}

export function liveReport(
  drill: LiveDrill,
  units: readonly Unit[],
  lines: readonly Line[],
  address: string,
): { readonly text: string; readonly verdict: Verdict } {
  const setups = lines.filter((l) => l.kind === 'setup');
  const lost = lines.filter((l) => l.kind === 'unrecordable');
  const records = lines.filter(
    (l): l is UnitRecord => l.kind !== 'setup' && l.kind !== 'unrecordable',
  );
  const whole: Check = {
    name: 'every_planned_unit_is_recorded',
    of: `of ${units.length} units`,
    n: records.length,
    needs: units.length,
    violations: lost.map((l) => `${l.key}: ${l.error}`),
  };
  const cancels = ofKind(records, 'cancel');
  const plans = units.flatMap((u) => (u.cancels === undefined ? [] : [u.cancels]));
  const calls = [...setups, ...records].flatMap((r) => r.calls);
  const asked: Check = check(
    'every_request_went_to_the_address',
    'model requests',
    calls.map((c) => ({
      where: c.unit,
      broke: hostOf(c.address) === hostOf(address) ? null : `went to ${c.address}`,
    })),
  );
  const checks =
    drill === 'adapter'
      ? [whole, asked, ...adapterChecks(setups, records)]
      : [
          whole,
          asked,
          ...cancelChecks(cancels, plans),
          cardCheck(setups),
          ruleCheck([...setups, ...records]),
        ];
  const verdict = gateOf(checks);
  const name =
    drill === 'adapter' ? 'The native adapter' : 'Gate 3, cancelling a run during a model step';
  // From where the requests went, not from what was asked for.
  const went = [...new Set(calls.map((c) => c.address))];
  const networks = [address, ...went].map(networkOf);
  const near = networks.includes('loopback')
    ? 'this machine'
    : networks.includes('private')
      ? 'a private network'
      : null;
  const title =
    near === null
      ? `${name}, live clauses, asked at ${address}`
      : `NOT LIVE, a server on ${near} (${address}) answered. ${name}`;
  const models = [...new Set(calls.flatMap((c) => (c.replyModel === null ? [] : [c.replyModel])))];
  return {
    verdict,
    text: [
      `${title}: ${verdictText(verdict)}`,
      ...checkLines(checks),
      'Notes',
      `  requests went to ${went.join(', ') || 'no address'}; the replies name the model ${models.join(', ') || 'nowhere'}`,
      ...(drill === 'adapter' ? adapterNotes(records) : cancelNotes(cancels, plans)),
    ].join('\n'),
  };
}
