// P2-H4, diagnosis only (not for merge): every sequence of H4_LEN slots through the real health job
// and the real breaker (a scripted fetch, a fake clock), counted by what a person would call wrong,
// and compared with the pure model of today's rule in h4-rules.ts; then the candidate rules, as
// models only, over the same sequences. The counts go to $H4_OUT.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EndpointBreaker } from '@agentic-dasher/agent';
import { schema } from '@agentic-dasher/db';
import type { ProbeFetch } from '@agentic-dasher/llm';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { llmHealthJob } from '../../src/llm/index.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import {
  ALPHABET,
  FAULTS,
  type Fault,
  faults,
  plain,
  RULES,
  run,
  SERVERS,
  type Server,
  STATUS,
  type Symbol,
  sequences,
  staged,
  show,
  type Word,
} from './h4-rules.ts';
import { localEndpoint, type Rig, rig, signal } from './harness.ts';

const OUT = process.env.H4_OUT ?? '/tmp/h4';
const LEN = Number(process.env.H4_LEN ?? 3);
const MINUTE = 60_000;
const T = schema.llmEndpoint;
const N = schema.notificationEvent;

class Tally {
  sequences = 0;
  wrong = 0;
  readonly count = new Map<Fault, number>();
  readonly example = new Map<Fault, string>();
  add(q: readonly Symbol[], words: readonly Word[]): void {
    this.sequences += 1;
    const found = faults(q, words);
    if (found.size > 0) this.wrong += 1;
    for (const f of found) {
      this.count.set(f, (this.count.get(f) ?? 0) + 1);
      if (!this.example.has(f)) {
        this.example.set(f, `${show(q)} -> ${words.map((w) => w ?? '.').join(' ')}`);
      }
    }
  }
  lines(name: string): string[] {
    return [
      `## ${name}: ${this.wrong} of ${this.sequences} sequences have a fault`,
      ...FAULTS.map(
        (f) => `${f}: ${this.count.get(f) ?? 0}   e.g. ${this.example.get(f) ?? '(none)'}`,
      ),
      '',
    ];
  }
}

/** The real job over one endpoint; each sequence is another endpoint (a new creation instant). */
class World {
  readonly r: Rig;
  readonly id: number;
  server: Server = 'W';
  n = 0;
  readonly context: JobContext;
  readonly fetch: ProbeFetch = async () => {
    const { door } = SERVERS[this.server];
    if (door === 'unreachable') throw new TypeError('fetch failed');
    const body = door === 'ok' ? '{"object":"list","data":[]}' : '{"error":{"message":"x"}}';
    return new Response(body, {
      status: STATUS[door],
      headers: { 'content-type': 'application/json' },
    });
  };
  private constructor(r: Rig, id: number) {
    this.r = r;
    this.id = id;
    this.context = {
      signal: signal(),
      runId: 1,
      reason: 'slot',
      coalescedSlots: 1,
      startedAt: '',
      report: () => {},
    };
  }
  static async open(): Promise<World> {
    const r = rig();
    r.db.exec('PRAGMA synchronous = OFF');
    const { key: _, ...input } = localEndpoint();
    const { endpoints } = await import('./harness.ts');
    r.route = endpoints({ keyless: true });
    const { endpoint } = await r.service.create(input, signal());
    expect(endpoint.disabledAt).toBeNull();
    return new World(r, endpoint.id);
  }
  job() {
    return llmHealthJob({
      db: this.r.db,
      secrets: this.r.secrets,
      now: this.r.clock.now,
      fetch: this.fetch,
    });
  }
  async calls(breaker: EndpointBreaker, x: Symbol): Promise<void> {
    if (x.calls === '-') return;
    // As the harness does: ask first, then report the call once.
    for (let i = 0; i < 3; i += 1) {
      if (await breaker.isOpen()) continue;
      if (x.calls === 's') await breaker.recordSuccess();
      else await breaker.recordFailure('server_error');
    }
  }
  async play(q: readonly Symbol[], restartAfter: number | null): Promise<Word[]> {
    const { db, clock, service } = this.r;
    this.n += 1;
    clock.t += 60 * MINUTE;
    const born = new Date(clock.t).toISOString();
    db.orm
      .update(T)
      .set({
        createdAt: born,
        updatedAt: born,
        consecutiveFailures: 0,
        lastFailureAt: null,
        breakerOpenUntil: null,
      })
      .where(eq(T.id, this.id))
      .run();
    const prefix = `llm-endpoint:${this.id}:${born}:`;
    let job = this.job();
    const words: Word[] = [];
    let slot = clock.t;
    for (const [i, x] of q.entries()) {
      if (i === restartAfter) job = this.job();
      slot += 15 * MINUTE;
      clock.t = slot - (x.calls === 'o' ? 2 : 8) * MINUTE;
      const served = service.forRole('planner');
      if (served === null) throw new Error('no endpoint');
      await this.calls(served.breaker, x);
      clock.t = slot;
      this.server = x.server;
      const detail = (await job.handler(this.context)) as { notices: number };
      if (detail.notices === 0) words.push(null);
      else {
        const key = db.orm.select({ key: N.key }).from(N).all().at(-1)?.key ?? '';
        if (!key.startsWith(prefix)) throw new Error('a notice of another endpoint');
        words.push(key.endsWith(':down') ? 'down' : 'up');
      }
    }
    // Only the notices of this sequence matter to the next ones' speed, not to their result.
    return words;
  }
}

/** One tally per rule and per set of sequences, from the pure models. */
function models(len: number, restartAfter: number | null) {
  const all = RULES.map(() => new Tally());
  const simple = RULES.map(() => new Tally());
  const stages = RULES.map(() => new Tally());
  for (const q of sequences(len)) {
    const isPlain = plain(q);
    const isStaged = staged(q);
    RULES.forEach((rule, i) => {
      const words = run(rule, q, restartAfter);
      all[i]?.add(q, words);
      if (isPlain) simple[i]?.add(q, words);
      if (isStaged) stages[i]?.add(q, words);
    });
  }
  return { all, simple, stages };
}

describe('every sequence of slots', () => {
  for (const restartAfter of [null, 2] as const) {
    it(`the real job, ${LEN} slots, restart ${restartAfter ?? 'never'}`, async () => {
      const all = new Tally();
      const simple = new Tally();
      let world = await World.open();
      let differs = 0;
      const first: string[] = [];
      const started = performance.now();
      for (const q of sequences(LEN)) {
        if (world.n >= 300) {
          world.r.dispose();
          world = await World.open();
        }
        const words = await world.play(q, restartAfter);
        all.add(q, words);
        if (plain(q)) simple.add(q, words);
        const said = run('today', q, restartAfter);
        if (JSON.stringify(said) !== JSON.stringify(words)) {
          differs += 1;
          if (first.length < 5) first.push(`${show(q)}: job ${words} model ${said}`);
        }
      }
      world.r.dispose();
      mkdirSync(OUT, { recursive: true });
      const name = `real-${LEN}${restartAfter === null ? '' : '-restart'}.txt`;
      writeFileSync(
        join(OUT, name),
        [
          `alphabet: ${ALPHABET.length} symbols; ${LEN} slots; restart ${restartAfter ?? 'never'}`,
          `sequences where the model of today's rule differs from the job: ${differs}`,
          ...first,
          `seconds: ${Math.round((performance.now() - started) / 1000)}`,
          '',
          ...all.lines('the real job, all sequences'),
          ...simple.lines('the real job, one server and one outage'),
        ].join('\n'),
      );
      expect(differs).toBe(0);
    }, 3_000_000);
  }
});

describe('the candidate rules, as models', () => {
  for (const len of new Set([3, LEN])) {
    for (const restartAfter of [null, 2] as const) {
      it(`${len} slots, restart ${restartAfter ?? 'never'}`, () => {
        const { all, simple, stages } = models(len, restartAfter);
        mkdirSync(OUT, { recursive: true });
        const table = (title: string, tallies: readonly Tally[]) => [
          `### ${title}: ${tallies[0]?.sequences} sequences`,
          `fault | ${RULES.join(' | ')}`,
          `any | ${tallies.map((t) => t.wrong).join(' | ')}`,
          ...FAULTS.map((f) => `${f} | ${tallies.map((t) => t.count.get(f) ?? 0).join(' | ')}`),
          '',
        ];
        writeFileSync(
          join(OUT, `models-${len}${restartAfter === null ? '' : '-restart'}.txt`),
          [
            ...table('all sequences', all),
            ...table('one server and one outage', simple),
            ...table('one server, one outage, the way it fails may change', stages),
            ...RULES.flatMap((rule, i) => simple[i]?.lines(`rule ${rule}, one outage`) ?? []),
            ...RULES.flatMap((rule, i) => all[i]?.lines(`rule ${rule}, all`) ?? []),
          ].join('\n'),
        );
        expect(all[0]?.sequences).toBe(ALPHABET.length ** len);
      }, 600_000);
    }
  }
});

describe('named cases, every rule', () => {
  const CASES: readonly (readonly [string, string])[] = [
    ['503, searches before slots 1 and 5 (the drill arm error_503)', 'So S- S- S- So S- S- S- W- W-'],
    ['refused, searches before slot 5 (the drill arm refused)', 'R- R- R- R- Ro R- R- R- W- W-'],
    ['refused, searches first (refused_after_searches)', 'Ro R- R- R- R- R- R- R- W- W-'],
    ['503 and nobody searches', 'S- S- S- S- W- W-'],
    ['503, the calls 8 minutes before the slot', 'Sh S- Sh S- W- W-'],
    ['model removed: free request 200, calls fail', 'Mo M- Mo M- Ws W-'],
    ['the same, repaired, and nobody searches', 'Mo M- M- W- W- W-'],
    ['429 for an hour, was up', 'L- L- L- L- W- W-'],
    ['429 for an hour after a refused outage', 'R- R- L- L- L- L- W- W-'],
    ['key revoked, answered 401', 'K- K- Ko K- W- W-'],
    ['key revoked, answered 403, searches', 'Go G- Go G- Ws W-'],
    ['key revoked, answered 403, nobody searches', 'G- G- G- G- W- W-'],
    ['side door 403, refused, back, no search', 'D- R- R- D- D- D-'],
    ['side door 500, refused, back, a search works', 'E- R- R- E- Es Es'],
    ['starts in stages: refused, then free 200 and calls fail, then works', 'Ro R- M- Mo W- Ws'],
    ['outage shorter than a slot, no search after', 'W- So W- W- W- Ws'],
  ];
  it('is written out', () => {
    const out = ['case | sequence | ' + RULES.join(' | ')];
    for (const [name, text] of CASES) {
      const q = text.split(' ').map((t) => {
        const x = ALPHABET.find((a) => a.server + a.calls === t);
        if (x === undefined) throw new Error(t);
        return x;
      });
      const cells = RULES.map((rule) => run(rule, q).map((w) => w ?? '.').join(' '));
      out.push(`${name} | ${text} | ${cells.join(' | ')}`);
    }
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, 'cases.txt'), `${out.join('\n')}\n`);
    expect(out).toHaveLength(CASES.length + 1);
  });
});
