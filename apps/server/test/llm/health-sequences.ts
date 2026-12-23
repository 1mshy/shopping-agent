// Sequences of health slots, for the job's "is down" and "is back" notices (S§5.7): what the server
// is at a slot and what the person's searches did before it, the rule as a pure function, and a
// player that takes a sequence through the real job and the real breaker.
import { schema } from '@agentic-dasher/db';
import type { ProbeFetch } from '@agentic-dasher/llm';
import { desc, eq } from 'drizzle-orm';
import { llmHealthJob, noConnectionFailures } from '../../src/llm/index.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import { endpoints, localEndpoint, type Rig, rig, signal } from './harness.ts';

/** Whether a model call would get a reply, and what the job's free request is answered. */
export const SERVERS = {
  /** Works. */
  W: { works: true, free: 200 },
  /** Works, its model list is refused. */
  D: { works: true, free: 403 },
  /** Works, its model list is broken. */
  E: { works: true, free: 500 },
  /** The model is gone or the account is empty: only the model list answers. */
  M: { works: false, free: 200 },
  S: { works: false, free: 503 },
  /** The connection is refused. */
  R: { works: false, free: null },
  K: { works: false, free: 401 },
  G: { works: false, free: 403 },
  /** Rate limited: neither working nor broken. */
  L: { works: null, free: 429 },
  /** No DNS: the network gate skips the run. */
  X: { works: false, free: 'skipped' },
} as const;
export type Server = keyof typeof SERVERS;

/** How three calls failed: answered with an error, no connection made, or no answer in time. */
type Failure = 'answered' | 'no_connection' | 'timeout';
/**
 * The calls before a slot: `-` none; `s` one that worked. Three that failed, 2 minutes before (the
 * breaker is open at the slot) or 8 minutes before (its window has passed): `o` and `h` answered,
 * `u` and `v` with no connection, `t` and `w` timed out. Beside the alphabet: `f` one answered
 * failure 8 minutes before; `q` one that worked 8 minutes before, on an endpoint broken at the
 * slot; `x` as `q`, and one answered failure right after it.
 */
export type Calls = '-' | 's' | 'o' | 'h' | 'u' | 'v' | 't' | 'w' | 'f' | 'q' | 'x';
const FAILED: Partial<Record<Calls, readonly [Failure, minutesBefore: number]>> = {
  o: ['answered', 2],
  h: ['answered', 8],
  u: ['no_connection', 2],
  v: ['no_connection', 8],
  t: ['timeout', 2],
  w: ['timeout', 8],
};
export interface Slot {
  readonly server: Server;
  readonly calls: Calls;
}
export type Word = 'down' | 'back' | null;

export const ALPHABET: readonly Slot[] = (Object.keys(SERVERS) as Server[]).flatMap((server) => {
  const calls =
    server === 'L' ? '-' : server === 'X' ? '-vw' : SERVERS[server].works ? '-souhvtw' : '-ouhvtw';
  return ([...calls] as Calls[]).map((c) => ({ server, calls: c }));
});

/** `So S- W-`: a letter for the server and one for the calls, a slot each. */
export const slots = (text: string): Slot[] =>
  text.split(' ').map((t) => ({ server: t[0] as Server, calls: t[1] as Calls }));
export const show = (q: readonly Slot[]) => q.map((x) => x.server + x.calls).join(' ');

/** Every sequence of `n` slots of the alphabet. */
export function* sequences(n: number): Generator<Slot[]> {
  if (n === 0) yield [];
  else for (const head of sequences(n - 1)) for (const x of ALPHABET) yield [...head, x];
}

/**
 * The rule, written apart from the job, over the runs of an outage and the calls that failed since
 * the last one that worked. `restartAt` is the slot before which the process starts again: it
 * forgets the runs and how the calls failed, not how many did, nor the last word.
 */
export function wordsByRule(q: readonly Slot[], restartAt: number | null = null): Word[] {
  let failed: (Failure | 'forgotten')[] = [];
  let runs: { readonly good: boolean; readonly manyFailed: boolean }[] = [];
  let missed = false;
  let down = false;
  return q.map(({ server, calls }, i) => {
    if (i === restartAt) {
      failed = failed.map(() => 'forgotten');
      runs = [];
      missed = false;
    }
    const three = FAILED[calls];
    if (three !== undefined) failed = [...failed, three[0], three[0], three[0]];
    else if (calls === 'f') failed = [...failed, 'answered'];
    else if (calls === 'x') failed = ['answered'];
    else if (calls !== '-') failed = [];
    const { free } = SERVERS[server];
    if (free === 'skipped') return null;

    const open = three?.[1] === 2;
    const firstMiss = !open && free === null && !missed;
    missed = !open && free === null;
    const against = open || free === 401 || free === null;
    const manyFailed = failed.length >= 3;
    runs.push({ good: !against && free === 200, manyFailed });
    if (firstMiss) return null;
    if (against) {
      if (down) return null;
      down = true;
      runs = runs.slice(-1);
      return 'down';
    }
    const aCallWorked = runs.some((r) => r.manyFailed) && failed.length === 0;
    const reached = !manyFailed && (free === 200 || free === 403);
    const reachedAgain =
      manyFailed &&
      failed.every((f) => f === 'no_connection') &&
      runs.slice(-2).filter((r) => r.good).length === 2;
    if (down && !aCallWorked && !reached && !reachedAgain) return null;
    const word = down ? 'back' : null;
    down = false;
    runs = [];
    return word;
  });
}

const MINUTE = 60_000;
export const context = (over: Partial<JobContext> = {}): JobContext => ({
  signal: signal(),
  runId: 1,
  reason: 'slot',
  coalescedSlots: 1,
  startedAt: '2026-12-22T12:00:00.000Z',
  report: () => {},
  ...over,
});

/** A database is changed for a new one after this many sequences: its notices slow the job's reads. */
const PER_DATABASE = 200;

/** Takes sequences, one after another, through the real job and the real breaker. */
export class SlotPlayer {
  #r: Rig;
  #id: number;
  #played = 0;
  readonly #context = context();
  #server: Server = 'W';

  private constructor(r: Rig, id: number) {
    this.#r = r;
    this.#id = id;
  }

  static async open(): Promise<SlotPlayer> {
    const { r, id } = await SlotPlayer.#install();
    return new SlotPlayer(r, id);
  }

  static async #install(): Promise<{ r: Rig; id: number }> {
    const r = rig();
    // Nothing here outlives the process, so no write waits for the disk.
    r.db.exec('PRAGMA synchronous = OFF');
    r.route = endpoints({ keyless: true });
    const { key: _, ...input } = localEndpoint();
    const { endpoint } = await r.service.create(input, signal());
    if (endpoint.disabledAt !== null) throw new Error('the endpoint was not switched on');
    return { r, id: endpoint.id };
  }

  dispose(): void {
    this.#r.dispose();
  }

  readonly #fetch: ProbeFetch = async () => {
    const { free } = SERVERS[this.#server];
    if (free === null || free === 'skipped') throw new TypeError('fetch failed');
    const body = free === 200 ? '{"object":"list","data":[]}' : '{"error":{"message":"x"}}';
    return new Response(body, { status: free, headers: { 'content-type': 'application/json' } });
  };

  #job() {
    const { db, secrets, clock } = this.#r;
    return llmHealthJob({ db, secrets, now: clock.now, fetch: this.#fetch });
  }

  async #call(calls: Calls): Promise<void> {
    const breaker = this.#r.service.forRole('planner')?.breaker;
    if (breaker === undefined) throw new Error('no endpoint');
    const failure = FAILED[calls]?.[0] ?? 'answered';
    const report = {
      answered: () => breaker.recordFailure('server_error', 500),
      no_connection: () => breaker.recordFailure('network', null),
      timeout: () => breaker.recordFailure('timeout', null),
    }[failure];
    const worked = calls === 's' || calls === 'q' || calls === 'x';
    // As the harness does: it asks the breaker, then reports the call once.
    for (let i = 0; i < (worked || calls === 'f' ? 1 : 3); i += 1) {
      if (await breaker.isOpen()) continue;
      await (worked ? breaker.recordSuccess() : report());
    }
    if (calls === 'x') await report();
  }

  /** The notices of a sequence, one word for each slot. Each sequence is an endpoint of its own. */
  async play(q: readonly Slot[], restartAt: number | null = null): Promise<Word[]> {
    if (this.#played === PER_DATABASE) {
      this.dispose();
      // Nothing above waits for more than a microtask. SQLite's finished statements are freed on the
      // event loop, so without a turn of it they pile up (gigabytes over a long run).
      await new Promise((resolve) => setImmediate(resolve));
      const { r, id } = await SlotPlayer.#install();
      this.#r = r;
      this.#id = id;
      this.#played = 0;
    }
    this.#played += 1;
    const { db, clock } = this.#r;
    const T = schema.llmEndpoint;
    const E = schema.notificationEvent;
    clock.advance(60 * MINUTE);
    const born = new Date(clock.now()).toISOString();
    db.orm
      .update(T)
      .set({
        createdAt: born,
        updatedAt: born,
        consecutiveFailures: 0,
        lastFailureAt: null,
        breakerOpenUntil: null,
      })
      .where(eq(T.id, this.#id))
      .run();
    let job = this.#job();
    let at = clock.now();
    const words: Word[] = [];
    for (const [i, { server, calls }] of q.entries()) {
      if (i === restartAt) {
        job = this.#job();
        noConnectionFailures(db).clear();
      }
      at += 15 * MINUTE;
      if (calls !== '-') {
        clock.t = at - (FAILED[calls]?.[1] ?? 8) * MINUTE;
        await this.#call(calls);
      }
      clock.t = at;
      if (server === 'X') {
        words.push(null);
        continue;
      }
      this.#server = server;
      const { notices } = (await job.handler(this.#context)) as { notices: number };
      const last = db.orm.select({ key: E.key }).from(E).orderBy(desc(E.id)).limit(1).get();
      if (notices > 0 && !last?.key.startsWith(`llm-endpoint:${this.#id}:${born}:`)) {
        throw new Error('a notice of another endpoint');
      }
      words.push(notices === 0 ? null : last?.key.endsWith(':down') ? 'down' : 'back');
    }
    return words;
  }
}
