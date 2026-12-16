// P2-F5, the follow-ups of PR 75: the probe part of a response shows the code's own words, and the
// health job's miss count starts again when an endpoint is switched off and on between runs.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { llmHealthJob } from '../../src/llm/index.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import { call } from '../auth/harness.ts';
import {
  endpoints,
  leaks,
  localEndpoint,
  type Rig,
  rig,
  signal,
  signIn,
  unreachable,
} from './harness.ts';

let r: Rig;
afterEach(() => r?.dispose());

const context = (): JobContext => ({
  signal: signal(),
  runId: 1,
  reason: 'slot',
  coalescedSlots: 1,
  startedAt: new Date().toISOString(),
  report: () => {},
});

// ---------------------------------------------------------------------------------------------
// Item 6: the probe view keeps a value that is exactly a word of the code's vocabulary for its
// field (and not the key itself); every other string is scrubbed as before; no object key is
// rewritten.

interface ProbeBody {
  readonly endpoint: { readonly id: number; readonly recordMeta: unknown };
  readonly probe: Record<string, unknown> & {
    readonly ok: boolean;
    readonly reason?: string;
    readonly sources?: Record<string, unknown>;
  };
}

describe('item 6: the probe part of a response shows the code’s own words', () => {
  it('shows the source `endpoint` on create and probe-again with a key holding that word', async () => {
    const key = 'my-endpoint-key-1234';
    r = rig();
    r.route = endpoints({ key });
    const cookie = await signIn(r);
    const created = await call(r.app, '/api/llm/endpoints', {
      body: localEndpoint({ key }),
      cookie,
    });
    expect(created.status).toBe(201);
    const a = (await created.json()) as ProbeBody;
    expect(a.probe.ok).toBe(true);
    expect(a.probe.sources?.contextLength).toBe('endpoint');
    const again = await call(r.app, `/api/llm/endpoints/${a.endpoint.id}/probe`, {
      method: 'POST',
      cookie,
    });
    expect(again.status).toBe(200);
    const b = (await again.json()) as ProbeBody;
    expect(b.probe.sources?.contextLength).toBe('endpoint');
    expect(leaks(JSON.stringify([a, b]), key)).toBe(false);
  });

  it('shows the reason `unreachable` beside the stored last probe', async () => {
    const key = 'sk-unreachable-key-1';
    r = rig();
    r.route = unreachable;
    const cookie = await signIn(r);
    const created = await call(r.app, '/api/llm/endpoints', {
      body: localEndpoint({ key }),
      cookie,
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as ProbeBody;
    expect(body.probe.ok).toBe(false);
    expect(body.probe.reason).toBe('unreachable');
    expect(body.endpoint.recordMeta).toMatchObject({ lastProbe: { reason: 'unreachable' } });
  });

  it('still scrubs a vocabulary word when it is the key itself, in any case', async () => {
    for (const key of ['endpoint', 'ENDPOINT']) {
      r = rig();
      r.route = endpoints({ key });
      const { probe } = await r.service.create(localEndpoint({ key }), signal());
      expect(probe.ok).toBe(true);
      if (!probe.ok) return;
      expect(probe.sources.contextLength).toBe('[REDACTED]');
      expect(JSON.stringify(probe).toLowerCase()).not.toContain('endpoint');
      r.dispose();
    }
  });

  it('still scrubs a failure reason that is the key itself', async () => {
    r = rig();
    r.route = unreachable;
    const { probe } = await r.service.create(localEndpoint({ key: 'unreachable' }), signal());
    expect(probe.ok).toBe(false);
    if (probe.ok) return;
    expect(probe.reason).toBe('[REDACTED]');
  });

  it('keeps a vocabulary word only in its own field', async () => {
    // `endpoint` is a source name, not a failure reason: as a reason it would be scrubbed. The
    // probe never writes it there, so this reads the view through the one way a word can reach a
    // field: the server's text, which is never vocabulary.
    const key = 'my-endpoint-key-1234';
    r = rig();
    r.route = () => ({ reject: new TypeError(`fetch failed: endpoint ${key}`) });
    const { probe } = await r.service.create(localEndpoint({ key }), signal());
    expect(probe.ok).toBe(false);
    if (probe.ok) return;
    expect(probe.reason).toBe('unreachable');
    expect(probe.message).not.toContain('endpoint');
    expect(leaks(JSON.stringify(probe), key)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Item 7: the health job's miss count is the connection's while it is read: an endpoint switched
// off between two runs is not read, so its count is dropped, and switched on again it starts at 0.

describe('item 7: the miss count after a switch-off and on', () => {
  it('starts again: one miss before the switch-off and one after is not down', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const job = llmHealthJob({ db: r.db, secrets: r.secrets, now: r.clock.now, fetch: r.fetch });
    const system = () =>
      r.db.orm
        .select()
        .from(schema.notificationEvent)
        .where(eq(schema.notificationEvent.kind, 'system'))
        .all();
    r.route = unreachable;
    await job.handler(context());
    await r.service.update(endpoint.id, { enable: false }, signal());
    await job.handler(context());
    await r.service.update(endpoint.id, { enable: true }, signal());
    expect(r.service.get(endpoint.id).disabledAt).toBeNull();
    await job.handler(context());
    expect(system()).toHaveLength(0);
    await job.handler(context());
    expect(system()).toHaveLength(1);
  });
});
