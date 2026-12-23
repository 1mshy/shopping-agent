// P2-H4, diagnosis only (not for merge): the real health job, the real breaker, the real adapters
// and the real harness call, over a scripted fetch and a fake clock. What it saw is written to
// $H4_OUT as text, so that the figures in the note are read from a file.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Run } from '@agentic-dasher/agent';
import { schema } from '@agentic-dasher/db';
import { ChatCompletionsAdapter, MessagesAdapter, type ProbeFetch } from '@agentic-dasher/llm';
import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { llmHealthJob } from '../../src/llm/index.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import {
  claude,
  endpoints,
  json,
  localEndpoint,
  type Reply,
  type Rig,
  rig,
  rowOf,
  type Seen,
  signal,
  unreachable,
} from './harness.ts';

const OUT = process.env.H4_OUT ?? '/tmp/h4';
const lines: string[] = [];
const say = (line = '') => lines.push(line);
afterAll(() => {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'repro.txt'), `${lines.join('\n')}\n`);
});

let r: Rig;
afterEach(() => r?.dispose());

const MINUTE = 60_000;
const context = (): JobContext => ({
  signal: signal(),
  runId: 1,
  reason: 'slot',
  coalescedSlots: 1,
  startedAt: new Date().toISOString(),
  report: () => {},
});
const notices = (rr: Rig) =>
  rr.db.orm
    .select()
    .from(schema.notificationEvent)
    .where(eq(schema.notificationEvent.kind, 'system'))
    .all();
const jobOf = (rr: Rig, fetch: ProbeFetch = rr.fetch, requestMs?: number) =>
  llmHealthJob({
    db: rr.db,
    secrets: rr.secrets,
    now: rr.clock.now,
    fetch,
    ...(requestMs === undefined ? {} : { requestMs }),
  });

/** One model call through the harness's Run and the real adapter, reported to the real breaker. */
async function modelCall(rr: Rig, role: 'planner' | 'judge'): Promise<string> {
  const endpoint = rr.service.forRole(role);
  if (endpoint === null) return 'no endpoint';
  const run = new Run({
    type: 'chat',
    budget: {
      maxTurns: 1,
      deadlineMs: 60_000,
      maxInputTokens: 1_000_000,
      maxSpend: { amountNanos: 1_000_000_000, currency: 'USD' },
    },
    clock: {
      now: rr.clock.now,
      // Real waits, which end with the call: the harness also sleeps to watch the call's deadline.
      sleep: (ms: number, stop?: AbortSignal) =>
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ms);
          t.unref();
          stop?.addEventListener('abort', () => resolve(), { once: true });
        }),
    },
    // One attempt: a retry only waits longer before the same failure is reported once.
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
  });
  const result = await run.call({
    endpoint,
    promptVersion: 'judge-1',
    system: [{ text: 'Judge.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Say ready.' }] }],
    effort: 'low',
    maxOutputTokens: 16,
  });
  return result.kind === 'failed' ? `failed:${result.failure.kind}` : result.kind;
}

/** The server as it is: what the free request gets, and what a model call gets. */
interface Server {
  readonly what: string;
  readonly route: (up: (q: Seen) => Reply) => (q: Seen) => Reply;
}
const isCall = (q: Seen) => q.method === 'POST';
const SERVERS: readonly Server[] = [
  {
    what: '503 to every request',
    route: () => () => json({ error: { message: 'loading' } }, 503),
  },
  {
    what: '/models answers 200, every model call answers 404 (the model was removed)',
    route: (up) => (q) => (isCall(q) ? json({ error: { message: 'no such model' } }, 404) : up(q)),
  },
  {
    what: '/models answers 200, every model call answers 429 insufficient_quota (no money left)',
    route: (up) => (q) =>
      isCall(q) ? json({ error: { message: 'quota', type: 'insufficient_quota' } }, 429) : up(q),
  },
  {
    what: '403 to every request (a gateway that refuses a revoked key with 403)',
    route: () => () => json({ error: { message: 'forbidden' } }, 403),
  },
];

const hhmm = (ms: number, from: number) => {
  const m = Math.round((ms - from) / MINUTE);
  return `+${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

describe('the lead, driven through the real job, breaker, adapter and harness', () => {
  for (const wire of ['chat_completions', 'anthropic_messages'] as const) {
    for (const server of SERVERS) {
      it(`${wire}: ${server.what}`, async () => {
        r = rig();
        // The adapters read their deadlines on the machine's clock.
        r.clock.t = Math.ceil(Date.now() / (15 * MINUTE)) * 15 * MINUTE;
        const role = wire === 'chat_completions' ? 'planner' : 'judge';
        const input = wire === 'chat_completions' ? localEndpoint() : claude();
        const { endpoint } = await r.service.create(input, signal());
        expect(endpoint.disabledAt).toBeNull();
        const up = endpoints();
        const job = jobOf(r);
        const t0 = r.clock.now();
        say(`### ${wire}: ${server.what}`);
        r.route = server.route(up);
        // Eight slots of outage: four searches' calls two minutes before slots 1 and 5.
        for (let slot = 1; slot <= 10; slot += 1) {
          const at = t0 + slot * 15 * MINUTE;
          if (slot === 9) r.route = up;
          let calls = '';
          if (slot === 1 || slot === 5) {
            r.clock.t = at - 2 * MINUTE;
            const got: string[] = [];
            for (let i = 0; i < 4; i += 1) got.push(await modelCall(r, role));
            calls = `; calls 2 min before: ${got.join(', ')}`;
          }
          r.clock.t = at;
          const row = rowOf(r.db, endpoint.id);
          const open = row?.breakerOpenUntil ?? null;
          const breaker =
            open !== null && Date.parse(open) > at
              ? 'open'
              : (row?.consecutiveFailures ?? 0) >= 3
                ? 'window passed'
                : 'closed';
          const before = notices(r).length;
          const detail = (await job.handler(context())) as { down: number[] };
          const fresh = notices(r).slice(before);
          say(
            `slot ${slot} ${hhmm(at, t0)} server ${slot >= 9 ? 'WORKS' : 'broken'}, breaker ${breaker}, job says ${detail.down.length > 0 ? 'down' : 'not down'}, notice: ${fresh.map((n) => n.text).join(' | ') || '-'}${calls}`,
          );
        }
        say(
          `notices: ${notices(r)
            .map((n) => n.key.split(':').at(-1))
            .join(', ')}`,
        );
        say();
      });
    }
  }

  it('a restart in the outage: an unreachable server, then 503, then the job of a new process', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    say('### a restart: refused twice (down), restart, then 503');
    let job = jobOf(r);
    r.route = unreachable;
    await job.handler(context());
    await job.handler(context());
    job = jobOf(r);
    r.route = () => json({ error: { message: 'loading' } }, 503);
    await job.handler(context());
    say(
      `endpoint ${endpoint.id}: ${notices(r)
        .map((n) => n.text)
        .join(' | ')}`,
    );
    say();
  });
});

// ---- Every outcome of the job's own request -------------------------------------------------

const failed = (code: string) =>
  Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
const headers = { 'content-type': 'application/json' };
const hanging = (init?: RequestInit) =>
  new Promise<never>((_, reject) => {
    init?.signal?.addEventListener('abort', () =>
      reject(new DOMException('This operation was aborted', 'AbortError')),
    );
  });
const text = (body: string, status = 200, type = 'application/json') =>
  new Response(body, { status, headers: { 'content-type': type } });
const model = JSON.stringify({ type: 'model', id: 'claude-haiku-5-5', display_name: 'H' });

const OUTCOMES: readonly (readonly [string, ProbeFetch])[] = [
  ['connection refused', () => Promise.reject(failed('ECONNREFUSED'))],
  ['DNS failure', () => Promise.reject(failed('ENOTFOUND'))],
  ['TLS error', () => Promise.reject(failed('CERT_HAS_EXPIRED'))],
  ['connection reset', () => Promise.reject(failed('ECONNRESET'))],
  ['timeout, no headers', (_i, init) => hanging(init)],
  [
    'timeout after 200 headers',
    async () =>
      new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { headers }),
  ],
  [
    '200, body cut off',
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"data":'));
          },
          pull(c) {
            c.error(failed('ECONNRESET'));
          },
        }),
        { headers },
      ),
  ],
  ...[301, 400, 401, 402, 403, 404, 408, 429, 500, 502, 503, 504, 529].map(
    (s) => [String(s), async () => text(JSON.stringify({ error: { message: 'x' } }), s)] as const,
  ),
  [
    '429 insufficient_quota',
    async () => text(JSON.stringify({ error: { message: 'x', type: 'insufficient_quota' } }), 429),
  ],
  ['200, an HTML page', async () => text('<html>hello</html>', 200, 'text/html')],
  ['200, empty body', async () => text('')],
  ['200, JSON of another shape', async () => text('{"hello":1}')],
  ['200, an error object', async () => text('{"error":{"message":"x"}}')],
  ['200, a list without this model', async () => text('{"object":"list","data":[{"id":"other"}]}')],
  ['200, right', async () => text(model)],
];

describe('every outcome of the job’s own request', () => {
  for (const wire of ['chat_completions', 'anthropic_messages'] as const) {
    it(`table for ${wire}`, async () => {
      say(`### outcomes: ${wire}`);
      say('outcome | failure kind, status | after up: run 1, run 2 | after down: run 1, run 2');
      const input = wire === 'chat_completions' ? localEndpoint() : claude();
      const role = wire === 'chat_completions' ? 'planner' : 'judge';
      for (const [name, fetch] of OUTCOMES) {
        const cells: string[] = [];
        let kind = '';
        for (const start of ['up', 'down'] as const) {
          r = rig();
          await r.service.create(input, signal());
          if (start === 'down') {
            // Down by the breaker, then its window passes.
            const b = r.service.forRole(role)?.breaker;
            for (let i = 0; i < 3; i += 1) await b?.recordFailure('server_error');
            await jobOf(r).handler(context());
            expect(notices(r)).toHaveLength(1);
            r.clock.advance(15 * MINUTE);
          }
          const job = jobOf(r, fetch, 60);
          const got: string[] = [];
          for (let run = 1; run <= 2; run += 1) {
            const before = notices(r).length;
            await job.handler(context());
            const fresh = notices(r).slice(before);
            got.push(fresh.map((n) => n.key.split(':').at(-1)).join('+') || '-');
            r.clock.advance(15 * MINUTE);
          }
          cells.push(got.join(', '));
          const served = r.service.forRole(role)?.endpoint;
          if (served !== undefined && kind === '') {
            const limits = { signal: signal(), deadlineAt: Date.now() + 60 };
            const e = { ...served, capabilities: UNKNOWN_CAPABILITIES };
            const a =
              wire === 'anthropic_messages'
                ? await new MessagesAdapter({ fetch }).getModel(e, limits)
                : await new ChatCompletionsAdapter({ fetch }).fetchJson(e, {
                    path: '/models',
                    from: 'base',
                    maxBytes: 4 * 1024 * 1024,
                    ...limits,
                  });
            kind = a.ok ? 'ok' : `${a.failure.kind}, ${a.failure.status}`;
          }
          r.dispose();
        }
        say(`${name} | ${kind} | ${cells.join(' | ')}`);
      }
      say();
    });
  }
});
