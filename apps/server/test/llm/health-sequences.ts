// Sequences of health slots, for the job's "is down" and "is back" notices (S§5.7): what the server
// is at a slot and what the person's searches did before it, the rule as a pure function, and a
// player that takes a sequence through the real job, its probe and the real breaker.
import { schema } from '@agentic-dasher/db';
import type { ProbeFetch } from '@agentic-dasher/llm';
import { desc, eq } from 'drizzle-orm';
import { llmHealthJob } from '../../src/llm/index.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import { endpoints, localEndpoint, type Rig, rig, signal } from './harness.ts';

/**
 * What a slot's server is: whether the probe gets a reply (`works`), whether a person's call does
 * (`person`, the truth a "back" is held to), and what the free request is answered.
 */
export const SERVERS = {
  /** Works. */
  W: { works: true, person: true, free: 200 },
  /** Works, its model list is refused. */
  D: { works: true, person: true, free: 403 },
  /** Works, its model list is broken. */
  E: { works: true, person: true, free: 500 },
  /** Works, too slowly for the probe. */
  Z: { works: false, person: true, free: 200 },
  /** Answers the probe, and fails every call of a person. */
  P: { works: true, person: false, free: 200 },
  /** The model is gone or the account is empty: only the model list answers. */
  M: { works: false, person: false, free: 200 },
  S: { works: false, person: false, free: 503 },
  /** The connection is refused. */
  R: { works: false, person: false, free: null },
  K: { works: false, person: false, free: 401 },
  G: { works: false, person: false, free: 403 },
  /** Rate limited: neither working nor broken. */
  L: { works: null, person: false, free: 429 },
  /** No DNS: the network gate skips the run. */
  X: { works: false, person: false, free: 'skipped' },
} as const;
export type Server = keyof typeof SERVERS;

/** How three calls failed: answered with an error, no connection made, or no answer in time. */
type Failure = 'answered' | 'no_connection' | 'timeout';
/**
 * The calls before a slot: `-` none; `s` one that worked. Three that failed, 2 minutes before (the
 * breaker is open at the slot) or 8 minutes before (its window has passed): `o` and `h` answered,
 * `u` and `v` with no connection, `t` and `w` timed out. `f` one answered failure 8 minutes before;
 * `q` one that worked 8 minutes before, on an endpoint that is broken by the slot; `x` one that
 * worked 8 minutes before, and one answered failure right after it.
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
const MINUTE = 60_000;
const SLOT_MS = 15 * MINUTE;
const HOUR_MS = 60 * MINUTE;

/** Every server with every kind of call before it: one that worked is `s` or `q` by the server. */
export const ALPHABET: readonly Slot[] = (Object.keys(SERVERS) as Server[]).flatMap((server) =>
  ([...(SERVERS[server].person ? '-souhvtwfx' : '-qouhvtwfx')] as Calls[]).map((calls) => ({
    server,
    calls,
  })),
);

/** The alphabet with one way to fail for the four that the breaker counts alike. */
export const SHORTER: readonly Slot[] = ALPHABET.filter(({ calls }) => !'uvtw'.includes(calls));

/** `So S- W-`: a letter for the server and one for the calls, a slot each. */
export const slots = (text: string): Slot[] =>
  text.split(' ').map((t) => ({ server: t[0] as Server, calls: t[1] as Calls }));
export const show = (q: readonly Slot[]) => q.map((x) => x.server + x.calls).join(' ');

/** Every sequence of `n` slots of an alphabet. */
export function* sequences(n: number, alphabet = ALPHABET): Generator<Slot[]> {
  if (n === 0) yield [];
  else for (const head of sequences(n - 1, alphabet)) for (const x of alphabet) yield [...head, x];
}

/** `count` sequences of `n` slots drawn from the alphabet, the same for the same seed. */
export function* drawn(count: number, n: number, seed: number): Generator<Slot[]> {
  let state = seed;
  const any = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return ALPHABET[Math.floor((state / 2 ** 32) * ALPHABET.length)] as Slot;
  };
  for (let i = 0; i < count; i += 1) yield Array.from({ length: n }, any);
}

/** What a sequence comes to: the notice at each slot, and the slots (from 1) a probe is sent at. */
export interface Played {
  readonly words: Word[];
  readonly probes: number[];
}

/**
 * The rule, written apart from the job, for one endpoint. Found down: something is found against it.
 * Found up again: a model call has worked, a person's or the probe's, and since then none has failed
 * and no run has found anything. The probe is sent only while it is held down, nothing is found
 * against it, the free request is not answered 429 and no call has worked.
 * A "down" is said at the slot that finds it. A "back" is too, but the n-th within 24 hours once it
 * has stood for n-1 hours, and never at a slot that could not reach the endpoint.
 * `restartAt` is the slot before which the process starts again: it forgets only that the last slot
 * could not reach the endpoint.
 */
export function playedByRule(q: readonly Slot[], restartAt: number | null = null): Played {
  let missed = false;
  let worked = false;
  let down = false;
  /** The slot it was last found to have gone down, or to be back, at. */
  let since = 0;
  let told = false;
  const backs: number[] = [];
  const probes: number[] = [];
  const words = q.map(({ server, calls }, i): Word => {
    if (i === restartAt) missed = false;
    if (calls !== '-') worked = calls === 's' || calls === 'q';
    const { free, works } = SERVERS[server];
    if (free === 'skipped') return null;

    const open = FAILED[calls]?.[1] === 2;
    const miss = !open && free === null;
    const first = miss && !missed;
    missed = miss;
    const found = open || miss || free === 401;
    if (found) worked = false;
    if (first) return null;
    if (down && !found && !worked && free !== 429) {
      probes.push(i + 1);
      worked = works === true;
    }
    const is = found || (down && !worked);
    if (is !== down) since = i;
    down = is;
    if (down === told) return null;
    const earlier = backs.filter((k) => (i - k) * SLOT_MS < 24 * HOUR_MS).length;
    if (!down && (i - since) * SLOT_MS < earlier * HOUR_MS) return null;
    told = down;
    if (!down) backs.push(i);
    return down ? 'down' : 'back';
  });
  return { words, probes };
}

/**
 * The slots (from 1) at which a played sequence says "back" of an endpoint whose calls fail then, and
 * which of the limits S§5.7 states each falls under: `call`, a person's call worked since the last run
 * (a slot the network gate skips has none); `probe`, the probe was answered and a person's call is
 * not; null, neither, which must not be.
 */
export function falseBacks(
  q: readonly Slot[],
  { words, probes }: Played,
): { slot: number; limit: 'call' | 'probe' | null }[] {
  return q.flatMap(({ server }, i) => {
    if (words[i] !== 'back' || SERVERS[server].person) return [];
    let from = i;
    while (q[from - 1]?.server === 'X') from -= 1;
    const worked = q.slice(from, i + 1).some(({ calls }) => calls === 's' || calls === 'q');
    const probed = server === 'P' && probes.includes(i + 1);
    return [{ slot: i + 1, limit: probed ? 'probe' : worked ? 'call' : null }];
  });
}

/** What a notice of the job is about, by its key: `down 1,2`, `up 1`, `down 2 up 1`. */
export function saidBy(key: string): string {
  const [, down, up] = /^llm-outage:.*:down=([\d,]*):up=([\d,]*)$/.exec(key) ?? [];
  if (down === undefined || up === undefined) throw new Error(`not a health notice: ${key}`);
  return [down === '' ? [] : `down ${down}`, up === '' ? [] : `up ${up}`].flat().join(' ');
}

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

  /** Model calls the job sent since the last look: only the job sends through this transport. */
  #sent = 0;

  readonly #fetch: ProbeFetch = async (input, init) => {
    const { free, works } = SERVERS[this.#server];
    if (init?.method === 'POST') {
      this.#sent += 1;
      if (works === null) throw new Error('a probe of an endpoint that answers 429');
      if (works) return this.#r.fetch(input, init);
      return new Response('{"error":{"message":"x"}}', { status: 503 });
    }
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
      answered: () => breaker.recordFailure('server_error'),
      no_connection: () => breaker.recordFailure('network'),
      timeout: () => breaker.recordFailure('timeout'),
    }[failure];
    const worked = calls === 's' || calls === 'q' || calls === 'x';
    // As the harness does: it asks the breaker, then reports the call once.
    for (let i = 0; i < (worked || calls === 'f' ? 1 : 3); i += 1) {
      if (await breaker.isOpen()) continue;
      await (worked ? breaker.recordSuccess() : report());
    }
    if (calls === 'x') await report();
  }

  /** The notices and probes of a sequence. Each sequence is an endpoint of its own. */
  async play(q: readonly Slot[], restartAt: number | null = null): Promise<Played> {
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
    // Past the 24 hours in which the notices of the sequence before hold a "back".
    clock.advance(25 * HOUR_MS);
    const born = new Date(clock.now()).toISOString();
    db.orm
      .update(T)
      .set({
        createdAt: born,
        updatedAt: born,
        consecutiveFailures: 0,
        lastFailureAt: null,
        breakerOpenUntil: null,
        workedAt: null,
        health: null,
      })
      .where(eq(T.id, this.#id))
      .run();
    let job = this.#job();
    let at = clock.now();
    const words: Word[] = [];
    const probes: number[] = [];
    for (const [i, { server, calls }] of q.entries()) {
      if (i === restartAt) job = this.#job();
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
      this.#sent = 0;
      const { notices } = (await job.handler(this.#context)) as { notices: number };
      if (this.#sent > 1) throw new Error('more than one probe at a slot');
      if (this.#sent === 1) probes.push(i + 1);
      const last = db.orm.select({ key: E.key }).from(E).orderBy(desc(E.id)).limit(1).get();
      const said = notices === 0 ? null : saidBy(last?.key ?? '');
      if (said !== null && !/^(down|up) \d+$/.test(said)) throw new Error(`not one word: ${said}`);
      words.push(said === null ? null : said.startsWith('down') ? 'down' : 'back');
    }
    return { words, probes };
  }
}
