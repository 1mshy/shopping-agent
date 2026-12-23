// The scheduled model health check (requirement 9): deterministic, no model call, one system
// notification when an endpoint goes down, none while it stays down, one when it is back.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { LLM_HEALTH_JOB_NAME, llmHealthJob } from '../../src/llm/index.ts';
import { JOB_NAMES } from '../../src/runtime.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import { createSecretBox } from '../../src/secrets/index.ts';
import {
  claude,
  endpoints,
  json,
  KEY,
  leaks,
  localEndpoint,
  type Rig,
  rig,
  signal,
  unreachable,
} from './harness.ts';

let r: Rig;
afterEach(() => r?.dispose());

function context(): JobContext {
  return {
    signal: signal(),
    runId: 1,
    reason: 'slot',
    coalescedSlots: 1,
    startedAt: new Date().toISOString(),
    report: () => {},
  };
}

/**
 * One run of the job. The job of a process is kept per rig (and per secrets box), since it counts
 * failed free requests in memory; a new rig over the same database is a restart.
 */
const jobs = new WeakMap<object, ReturnType<typeof llmHealthJob>>();
async function check(rr: Rig, secrets = rr.secrets) {
  let job = jobs.get(secrets);
  if (job === undefined) {
    job = llmHealthJob({
      db: rr.db,
      secrets,
      now: rr.clock.now,
      fetch: rr.fetch,
      log: (l) => rr.logs.push(l),
    });
    jobs.set(secrets, job);
  }
  return job.handler(context());
}

const events = (rr: Rig) =>
  rr.db.orm
    .select()
    .from(schema.notificationEvent)
    .where(eq(schema.notificationEvent.kind, 'system'))
    .all();

describe('the model health job (requirement 9)', () => {
  it('is registered beside the other jobs, every 15 minutes, behind the network gate', () => {
    expect(JOB_NAMES).toContain(LLM_HEALTH_JOB_NAME);
    r = rig();
    const job = llmHealthJob({ db: r.db, secrets: r.secrets, now: r.clock.now });
    expect(job).toMatchObject({ name: 'llm-health', cron: '*/15 * * * *', networkGate: true });
  });

  it('sends nothing and raises nothing without an enabled endpoint', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    r.service.disable(endpoint.id);
    const before = r.fetch.seen.length;
    await check(r);
    expect(r.fetch.seen.length).toBe(before);
    expect(events(r)).toHaveLength(0);
  });

  it('asks only the free model record of a healthy endpoint, never a completion', async () => {
    r = rig();
    await r.service.create(localEndpoint(), signal());
    await r.service.create(claude(), signal());
    const before = r.fetch.seen.length;
    await check(r);
    const asked = r.fetch.seen.slice(before).map((s) => `${s.method} ${s.url}`);
    expect(asked.sort()).toEqual([
      'GET http://127.0.0.1:8080/v1/models',
      'GET https://api.anthropic.com/v1/models/claude-haiku-5-5',
    ]);
    expect(events(r)).toHaveLength(0);
  });

  it('notifies once when an endpoint goes down, never again while down, once when it is back', async () => {
    r = rig();
    r.route = endpoints({ basePath: '/secret-path/v1' });
    const base = 'http://127.0.0.1:8080/secret-path/v1';
    const saved = await r.service.create(
      localEndpoint({ name: 'Basement GPU', baseUrl: base }),
      signal(),
    );
    expect(saved.endpoint.disabledAt).toBeNull();
    r.route = unreachable;
    await check(r);
    expect(events(r)).toHaveLength(0);
    await check(r);
    await check(r);
    const down = events(r);
    expect(down).toHaveLength(1);
    expect(down[0]?.text).toMatch(/planner/);
    expect(down[0]?.text).toMatch(/Basement GPU/);
    expect(down[0]?.text).not.toMatch(/secret-path|127\.0\.0\.1|8080/);
    // A restart (a new job over the same database) does not notify again.
    // Nor a back notice: one failed request after a restart is not yet evidence either way.
    const restarted = rig({ temp: r.temp });
    restarted.route = unreachable;
    await check(restarted);
    expect(events(r)).toHaveLength(1);
    await check(restarted);
    expect(events(r)).toHaveLength(1);
    r.route = endpoints({ basePath: '/secret-path/v1' });
    await check(r);
    await check(r);
    const all = events(r);
    expect(all).toHaveLength(2);
    expect(all[1]?.text).toMatch(/back/);
    // An unreachable endpoint is down only on the second run that cannot reach it (L7).
    r.route = unreachable;
    await check(r);
    expect(events(r)).toHaveLength(2);
    await check(r);
    expect(events(r)).toHaveLength(3);
  });

  it('counts an open breaker as down, and still asks for the free model record alone', async () => {
    r = rig();
    await r.service.create(localEndpoint(), signal());
    const breaker = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 3; i++) await breaker?.recordFailure('server_error');
    const before = r.fetch.seen.length;
    await check(r);
    expect(r.fetch.seen.slice(before).map((s) => `${s.method} ${s.path}`)).toEqual([
      'GET /v1/models',
    ]);
    expect(events(r)).toHaveLength(1);
    expect(events(r)[0]?.text).toMatch(/is down: its last calls failed/);
  });

  it('counts a key that cannot be decrypted, or one the endpoint refuses, as down', async () => {
    r = rig();
    await r.service.create(claude(), signal());
    await check(r, createSecretBox(Buffer.alloc(32, 3)));
    expect(events(r)).toHaveLength(1);
    expect(events(r)[0]?.text).toMatch(/decrypt/);
    r.dispose();
    r = rig();
    await r.service.create(claude(), signal());
    r.route = endpoints({ key: 'another-key-entirely-0000' });
    await check(r);
    expect(events(r)).toHaveLength(1);
    expect(leaks(JSON.stringify(events(r)) + r.logs.join('\n'), KEY)).toBe(false);
  });

  it("does not count a side door's 403 or a server error as down", async () => {
    r = rig();
    await r.service.create(localEndpoint(), signal());
    r.route = () => json({ error: { message: 'forbidden' } }, 403);
    await check(r);
    r.route = () => json({ error: { message: 'oops' } }, 500);
    await check(r);
    expect(events(r)).toHaveLength(0);
  });
});
