// The model health job as the runtime composes it (S§5.7): why an endpoint that was told down is not
// shown back is written to the server's log, by code and id. Its endpoint is a scripted transport.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it, vi } from 'vitest';
import { LLM_HEALTH_PROBES_PER_DAY } from '../../src/llm/health-probe.ts';
import { llmHealthJob } from '../../src/llm/index.ts';
import { keyContext } from '../../src/llm/store.ts';
import { createRuntime, type Runtime } from '../../src/runtime.ts';
import { endpoints, json, localEndpoint, type Rig, rig, rowOf, signal } from '../llm/harness.ts';
import { context } from '../llm/health-sequences.ts';

let r: Rig;
let runtime: Runtime | undefined;
afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  r.dispose();
});

const { run, llmEndpoint: T } = schema;
/** One probe that failed, as the job records it, and 95 more like it. */
async function spent(id: number): Promise<void> {
  r.route = (q) => (q.method === 'POST' ? json({}, 503) : endpoints()(q));
  const { db, secrets, clock, fetch } = r;
  await llmHealthJob({ db, secrets, now: clock.now, fetch }).handler(context());
  const [first] = db.orm.select().from(run).all();
  if (first === undefined) throw new Error(`no probe of endpoint ${id}`);
  const { id: _, ...copy } = first;
  for (let i = 1; i < LLM_HEALTH_PROBES_PER_DAY; i += 1) db.orm.insert(run).values(copy).run();
}
/** A key shorter than a run record can scrub, as rows older than the rule may hold. */
function shortKey(id: number): void {
  const row = rowOf(r.db, id);
  if (row === undefined) throw new Error('no row');
  const authEnc = r.secrets.encrypt('short', keyContext(row));
  r.db.orm.update(T).set({ authEnc }).where(eq(T.id, id)).run();
  r.route = () => json({ object: 'list', data: [] });
}
function unwritable(): void {
  r.db.exec(
    `CREATE TRIGGER no_probe BEFORE INSERT ON run WHEN NEW.type = 'health_probe'
     BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
}

it.each([
  ['the day’s probes are spent', spent, 'llm: health_probe_limit endpoint=1'],
  ['a probe cannot be recorded', unwritable, 'llm: health_probe_not_recorded endpoint=1'],
  ['a probe throws', shortKey, 'llm: health_probe_error endpoint=1 error=RangeError'],
])('the log says so when %s', async (_when, prepare, line) => {
  r = rig();
  const { endpoint } = await r.service.create(localEndpoint(), signal());
  const { db, secrets, clock, fetch } = r;
  r.route = () => json({}, 401);
  await llmHealthJob({ db, secrets, now: clock.now, fetch }).handler(context());
  r.route = endpoints();
  await prepare(endpoint.id);

  vi.stubGlobal('fetch', fetch);
  const lines: string[] = [];
  vi.spyOn(console, 'warn').mockImplementation((text) => lines.push(String(text)));
  runtime = createRuntime({
    db,
    dataDir: r.temp.dir,
    secrets,
    market: () => null,
    robotsMode: () => 'ignore',
    network: {
      open() {
        throw new Error('the network is not reachable in this test');
      },
    },
    scheduler: { probe: async () => true },
    sweep: { logger: () => {} },
    onError: () => {},
  });
  runtime.start();
  await vi.waitFor(() => expect(lines).toContain(line), 10_000);
  expect(lines.filter((l) => l.startsWith('llm: '))).toEqual([line]);
  expect(lines.join()).not.toContain('short');
});
