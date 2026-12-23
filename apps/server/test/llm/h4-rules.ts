// P2-H4, diagnosis only (not for merge): the alphabet of the brute force, the candidate rules as
// pure functions, and what a person would call wrong in the notices of a sequence.

/** What the server is during a slot: whether a model call would get a reply, and the free request's answer. */
export const SERVERS = {
  W: { works: true, door: 'ok', say: 'works; free request 200' },
  D: { works: true, door: 'shut', say: 'works; free request 403 (side door)' },
  E: { works: true, door: 'error', say: 'works; free request 500 (side door)' },
  M: { works: false, door: 'ok', say: 'every call fails; free request 200' },
  S: { works: false, door: 'error', say: '503 to everything' },
  R: { works: false, door: 'unreachable', say: 'connection refused' },
  K: { works: false, door: 'refused', say: '401 to everything' },
  G: { works: false, door: 'shut', say: '403 to everything' },
  L: { works: null, door: 'limited', say: '429 to everything' },
} as const;
export type Server = keyof typeof SERVERS;
export type Door = (typeof SERVERS)[Server]['door'];
export const STATUS: Record<Exclude<Door, 'unreachable'>, number> = {
  ok: 200,
  shut: 403,
  error: 503,
  refused: 401,
  limited: 429,
};

/**
 * What the person's searches did before the slot: `-` nothing; `s` a call that got a reply;
 * `o` three failed calls 2 minutes before the slot (the breaker is open at the slot);
 * `h` three failed calls 8 minutes before (its window has passed at the slot);
 * `b` as `h`, on an endpoint that works again at the slot (a short fault nobody has called since).
 */
export type Calls = '-' | 's' | 'o' | 'h' | 'b';
export interface Symbol {
  readonly server: Server;
  readonly calls: Calls;
}
export const ALPHABET: readonly Symbol[] = (Object.keys(SERVERS) as Server[]).flatMap((server) => {
  const works = SERVERS[server].works;
  const calls: Calls[] = works === null ? ['-'] : works ? ['-', 's', 'b'] : ['-', 'o', 'h'];
  return calls.map((c) => ({ server, calls: c }));
});
export const show = (q: readonly Symbol[]) => q.map((x) => x.server + x.calls).join(' ');

export type Word = 'down' | 'up' | null;

// ---- The breaker's row at the slot ----------------------------------------------------------

/** Failures after the calls (3 stands for 3 or more), and whether the window is still open. */
export function breakerAt(failures: number, x: Symbol): { failures: number; open: boolean } {
  if (x.calls === 's') return { failures: 0, open: false };
  if (x.calls === '-') return { failures, open: false };
  return { failures: 3, open: x.calls === 'o' };
}

// ---- The rules ------------------------------------------------------------------------------

export const RULES = ['today', 'A', 'B', 'C', 'C0', 'C2', 'C+', 'D'] as const;
export type Rule = (typeof RULES)[number];

export interface State {
  /** Kept in the outbox. */
  readonly down: boolean;
  /** In memory: gone at a restart. */
  readonly misses: number;
  /** In memory: the free request failed during this outage. */
  readonly doorFailed: boolean;
  /** In memory: the breaker had opened during this outage. */
  readonly callsFailed: boolean;
  /** In memory, rule C2 only: free requests in a row that succeeded while down. */
  readonly oks: number;
}
export const START: State = {
  down: false,
  misses: 0,
  doorFailed: false,
  callsFailed: false,
  oks: 0,
};
export const restarted = (s: State): State => ({ ...START, down: s.down });

export function step(
  rule: Rule,
  s: State,
  at: { readonly failures: number; readonly open: boolean; readonly door: Door },
): { readonly state: State; readonly word: Word } {
  const { failures, open, door } = at;
  const to = (down: boolean, over: Partial<State> = {}) => ({
    state: down
      ? {
          down,
          misses: 0,
          doorFailed: s.doorFailed,
          callsFailed: s.callsFailed || failures >= 3,
          oks: 0,
          ...over,
        }
      : { ...START, ...over },
    word: (down === s.down ? null : down ? 'down' : 'up') as Word,
  });
  const failing = s.doorFailed || door !== 'ok';
  if (open) return to(true, { doorFailed: rule === 'C0' ? s.doorFailed : failing });
  if (door === 'refused') return to(true, { doorFailed: true });
  if (door === 'unreachable' || (rule === 'D' && door !== 'ok')) {
    const misses = s.misses + 1;
    // One such run is not evidence either way.
    if (misses === 1) return { state: { ...s, misses, doorFailed: true }, word: null };
    return to(true, { misses, doorFailed: true });
  }
  if (!s.down) {
    const both = rule === 'C+' && failures >= 3 && door !== 'ok';
    return both ? to(true, { doorFailed: true }) : to(false);
  }
  const stay = to(true, { doorFailed: failing });
  const back = to(false);
  if (rule === 'today' || rule === 'D') return back;
  // The breaker had opened in this outage and is closed now: a call got a reply since.
  if (failures === 0 && s.callsFailed) return back;
  // The door is shut (a 4xx that is no 401 or 429): it is reached, and no call has failed since.
  if (door === 'shut' && failures === 0) return back;
  if (door !== 'ok') return stay;
  if (rule === 'A' || failures === 0) return back;
  if (rule === 'B') return stay;
  // C: calls failed and none has worked since. The free request's success is news only if it failed.
  if (rule === 'C2' && s.doorFailed && s.oks === 0) return to(true, { oks: 1 });
  return s.doorFailed ? back : stay;
}

export function run(rule: Rule, q: readonly Symbol[], restartAfter: number | null = null): Word[] {
  let state = START;
  let failures = 0;
  return q.map((x, i) => {
    if (i === restartAfter) state = restarted(state);
    const b = breakerAt(failures, x);
    failures = b.failures;
    const r = step(rule, state, { ...b, door: SERVERS[x.server].door });
    state = r.state;
    return r.word;
  });
}

// ---- What a person would call wrong ---------------------------------------------------------

export const FAULTS = [
  'false_back', // "is back" while every call fails
  'back_while_429', // "is back" while everything is answered 429
  'false_down', // "is down" for an endpoint that works at that slot
  'two_downs', // two "down" with no "back" between
  'back_first', // "back" with no "down" before
  'down_again', // a second "down" inside one unbroken outage
  'no_down', // broken for the last two slots or more, with evidence, and the last word is not "down"
  'no_down_unseen', // the same, with nothing the job could have seen
  'no_back', // working for the last two slots or more, with evidence, and the last word is "down"
  'no_back_unseen', // the same, with nothing the job could have seen
] as const;
export type Fault = (typeof FAULTS)[number];

export function faults(q: readonly Symbol[], words: readonly Word[]): Set<Fault> {
  const out = new Set<Fault>();
  let last: Word = null;
  let downsInOutage = 0;
  q.forEach((x, i) => {
    const { works } = SERVERS[x.server];
    const w = words[i] ?? null;
    if (works === true) downsInOutage = 0;
    if (w === 'up') {
      if (works === false) out.add('false_back');
      if (works === null) out.add('back_while_429');
      if (last !== 'down') out.add('back_first');
    }
    if (w === 'down') {
      if (works === true) out.add('false_down');
      if (last === 'down') out.add('two_downs');
      downsInOutage += 1;
      if (downsInOutage > 1) out.add('down_again');
    }
    last = w ?? last;
  });
  const tail = (works: boolean) => {
    let n = q.length;
    while (n > 0 && SERVERS[(q[n - 1] as Symbol).server].works === works) n -= 1;
    return q.slice(n);
  };
  const broken = tail(false);
  if (broken.length >= 2 && last !== 'down') {
    const seen = broken.some(
      (x) => x.calls !== '-' || !['ok', 'shut'].includes(SERVERS[x.server].door),
    );
    out.add(seen ? 'no_down' : 'no_down_unseen');
  }
  const working = tail(true);
  if (working.length >= 2 && last === 'down') {
    const seen = working.some((x) => x.calls === 's' || SERVERS[x.server].door === 'ok');
    out.add(seen ? 'no_back' : 'no_back_unseen');
  }
  return out;
}

/** Every sequence of `n` symbols, in order. */
export function* sequences(n: number): Generator<Symbol[]> {
  const index = new Array<number>(n).fill(0);
  for (;;) {
    yield index.map((i) => ALPHABET[i] as Symbol);
    let k = n - 1;
    while (k >= 0 && index[k] === ALPHABET.length - 1) index[k--] = 0;
    if (k < 0) return;
    index[k] = (index[k] as number) + 1;
  }
}

/** One server, one outage: one kind of working endpoint, broken in one way for one stretch. */
export function plain(q: readonly Symbol[]): boolean {
  const good = new Set(q.filter((x) => SERVERS[x.server].works === true).map((x) => x.server));
  const bad = new Set(q.filter((x) => SERVERS[x.server].works !== true).map((x) => x.server));
  if (good.size > 1 || bad.size !== 1) return false;
  const shape = q.map((x) => (SERVERS[x.server].works === true ? 'w' : 'x')).join('');
  return /^w*x+w*$/.test(shape);
}

/** The same, but the way it fails may change during the outage (a server that starts in stages). */
export function staged(q: readonly Symbol[]): boolean {
  const good = new Set(q.filter((x) => SERVERS[x.server].works === true).map((x) => x.server));
  const shape = q.map((x) => (SERVERS[x.server].works === true ? 'w' : 'x')).join('');
  return good.size <= 1 && /^w*x+w*$/.test(shape);
}
