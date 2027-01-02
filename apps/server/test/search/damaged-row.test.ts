// P2-W4f: at the next start each search a dead process left open is ended for itself, so one whose row
// is damaged, or cannot be written, does not keep the others open.
import { openDatabase, schema } from '@agentic-dasher/db';
import { asc, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RUN_LOCK_WAIT_MS } from '../../src/runs/tx.ts';
import { CA, PROFILE, World } from './harness.ts';

let w: World;
beforeEach(() => {
  w = new World();
});
afterEach(() => w.dispose());

const SECRET = '{"secret":"text of the row';
const INTERRUPTED = { kind: 'failed', code: 'interrupted' };
const record = (host: string) => ({
  sources: [
    {
      ...{ kind: 'store', host, storeId: null, enabled: true, attempted: true, completed: true },
      ...{ walled: false, timedOut: false, foundUnverified: 0, verified: 1 },
    },
  ],
});

/** A search as a process that died left it, its log holding a record of this host where one is given. */
function left(host?: string, status: 'queued' | 'running' = 'running'): number {
  const at = w.clock.iso;
  const id = w.db.orm
    .insert(schema.searchRun)
    .values({
      ...{ profileId: PROFILE, mode: 'fast', status, input: 'Widget', ...CA },
      ...{ budget: {}, createdAt: at, cancelRequestedAt: null, endedAt: null },
      ...{ intent: null, coverage: null, result: null, runId: null },
    })
    .returning({ id: schema.searchRun.id })
    .get().id;
  if (host !== undefined) {
    const payload = { blockId: 1, block: { type: 'coverage', coverage: record(host) } };
    w.db.orm
      .insert(schema.searchEvent)
      .values({
        searchRunId: id,
        profileId: PROFILE,
        seq: 1,
        event: 'block',
        payload,
        createdAt: at,
      })
      .run();
  }
  return id;
}

/** The table refuses such a value: a damaged file holds it all the same. */
function damage(id: number, column: string, value: string): void {
  w.exec('PRAGMA ignore_check_constraints = ON');
  w.db.orm.run(sql`update search_run set ${sql.raw(column)} = ${value} where id = ${id}`);
  w.exec('PRAGMA ignore_check_constraints = OFF');
}

/** The service on a connection that says which wait each transaction begins with, `before` it does. */
function watched(before: (n: number) => void = () => {}) {
  const waits: number[] = [];
  let wait = Number.NaN;
  const exec = (statement: string) => {
    const set = /^PRAGMA busy_timeout = (\d+)$/.exec(statement);
    if (set) wait = Number(set[1]);
    if (statement === 'BEGIN IMMEDIATE') before(waits.push(wait));
    w.db.exec(statement);
  };
  return { svc: w.build({ db: { ...w.db, exec } }), waits };
}

interface Row {
  id: number;
  status: string;
  ended_at: string | null;
  coverage_json: string | null;
  result_json: string | null;
}
/** The rows as they are stored: a damaged one cannot be read by its columns' types. */
const rows = () => w.db.orm.all<Row>(sql`select * from search_run order by id`);
const ends = (id: number) => w.events(id).filter((e) => e.event === 'end');

function expectEnded(id: number, coverage: unknown): void {
  const row = rows().find((r) => r.id === id);
  expect(row).toMatchObject({ status: 'failed', ended_at: w.clock.iso });
  expect(JSON.parse(row?.coverage_json ?? '')).toEqual(coverage);
  expect(JSON.parse(row?.result_json ?? '')).toMatchObject(INTERRUPTED);
  expect(ends(id)).toMatchObject([{ status: 'failed', coverage }]);
}

describe.each(['budget_json', 'intent_json', 'coverage_json', 'result_json'])(
  'a search whose %s is damaged',
  (column) => {
    it.each([0, 1, 2])('is ended, and so are the others: it is number %i of three', (place) => {
      const hosts = ['a.example.ca', 'b.example.ca', 'c.example.ca'];
      const ids = hosts.map((host, i) => left(i === place ? undefined : host));
      damage(ids[place] as number, column, SECRET);
      const svc = w.build();
      expect(svc.recover()).toBe(3);
      ids.forEach((id, i) => {
        expectEnded(id, i === place ? { sources: [] } : record(hosts[i] as string));
      });
      expect(w.logs).toEqual([]);
      const after = rows();
      expect(svc.recover()).toBe(0);
      expect(rows()).toEqual(after);
    });

    it('keeps the record its log holds', () => {
      const id = left('a.example.ca');
      damage(id, column, SECRET);
      expect(w.build().recover()).toBe(1);
      expectEnded(id, record('a.example.ca'));
    });
  },
);

it('a record the row itself holds goes before the log’s, unless this version does not know it', () => {
  const ids = [left('a.example.ca'), left('a.example.ca')];
  damage(ids[0] as number, 'coverage_json', JSON.stringify(record('own.example.ca')));
  damage(ids[1] as number, 'coverage_json', '{"sources":[{"kind":"store"}]}');
  expect(w.build().recover()).toBe(2);
  expectEnded(ids[0] as number, record('own.example.ca'));
  expectEnded(ids[1] as number, record('a.example.ca'));
});

describe('a search that cannot be ended', () => {
  it.each([0, 1, 2])('is left as it is and logged by its id: number %i of three', (place) => {
    const ids = [left(), left(), left()];
    const bad = ids[place] as number;
    // No end is at or after this time, so the table takes none.
    damage(bad, 'created_at', SECRET);
    const svc = w.build();
    const was = rows()[place];
    expect(svc.recover()).toBe(2);
    for (const id of ids) if (id !== bad) expectEnded(id, { sources: [] });
    // Not half of it either: its log has no end.
    expect([rows()[place], ends(bad)]).toEqual([was, []]);
    const said = { level: 'error', event: 'search_recover_failed', searchRunId: bad };
    expect(w.logs).toEqual([{ ...said, error: expect.any(String) }]);
    expect(JSON.stringify(w.logs)).not.toContain('secret');
    // The next start tries it again, and ends it once its row is sound.
    expect(svc.recover()).toBe(0);
    expect(w.logs).toHaveLength(2);
    damage(bad, 'created_at', w.clock.iso);
    expect(svc.recover()).toBe(1);
    expectEnded(bad, { sources: [] });
  });
});

it('a search that had not begun its work is ended too', () => {
  const ids = [left(undefined, 'queued'), left()];
  expect(w.build().recover()).toBe(2);
  for (const id of ids) expectEnded(id, { sources: [] });
});

it('a search that another process ends after it was listed keeps that end and its result', () => {
  const ids = [left(), left('a.example.ca'), left()];
  const theirs = ids[1] as number;
  const other = openDatabase(w.tmp.file);
  const end = JSON.stringify({ status: 'completed', coverage: record('a.example.ca') });
  const { svc } = watched((n) => {
    if (n !== 2) return;
    other.orm.run(sql`insert into search_event
      (search_run_id, profile_id, seq, event, payload_json, created_at)
      values (${theirs}, ${PROFILE}, 2, 'end', ${end}, ${w.clock.iso})`);
    other.orm.run(sql`update search_run set status = 'completed', ended_at = ${w.clock.iso},
      coverage_json = ${JSON.stringify(record('a.example.ca'))}, result_json = '{"kind":"ranked"}'
      where id = ${theirs}`);
  });
  const ended = svc.recover();
  other.close();
  expect(ended).toBe(2);
  expect(rows()[1]).toMatchObject({
    ...{ status: 'completed', ended_at: w.clock.iso, result_json: '{"kind":"ranked"}' },
    coverage_json: JSON.stringify(record('a.example.ca')),
  });
  expect(ends(theirs)).toMatchObject([{ status: 'completed' }]);
  expect(w.logs).toEqual([]);
  for (const id of ids) if (id !== theirs) expectEnded(id, { sources: [] });
});

describe('a locked database', () => {
  it('is waited for once, not once for each search, and each is tried and logged', () => {
    const ids = Array.from({ length: 12 }, () => left());
    const { svc, waits } = watched();
    const other = openDatabase(w.tmp.file);
    other.exec('BEGIN IMMEDIATE');
    expect(svc.recover()).toBe(0);
    other.exec('ROLLBACK');
    other.close();
    expect(waits).toEqual([RUN_LOCK_WAIT_MS, ...Array(11).fill(0)]);
    expect(w.logs.map((r) => r.searchRunId)).toEqual(ids);
    // The next start waits for it again.
    waits.length = 0;
    expect(svc.recover()).toBe(12);
    expect(waits).toEqual(Array(12).fill(RUN_LOCK_WAIT_MS));
  });

  it('a search that fails for another reason takes no wait from those after it', () => {
    const ids = [left(), left(), left()];
    damage(ids[0] as number, 'created_at', SECRET);
    const { svc, waits } = watched();
    expect(svc.recover()).toBe(2);
    expect(waits).toEqual(Array(3).fill(RUN_LOCK_WAIT_MS));
  });

  it('ends none: each is logged, and the next try ends them all', () => {
    const ids = [left(), left()];
    const svc = w.build();
    const other = openDatabase(w.tmp.file);
    other.exec('BEGIN IMMEDIATE');
    expect(svc.recover()).toBe(0);
    other.exec('ROLLBACK');
    other.close();
    expect(w.logs).toMatchObject(
      ids.map((searchRunId) => ({ searchRunId, error: 'RunStoreBusyError' })),
    );
    expect(rows().map((r) => r.status)).toEqual(['running', 'running']);
    expect(svc.recover()).toBe(2);
    for (const id of ids) expectEnded(id, { sources: [] });
  });

  it('locked after the first was ended: the next try ends the rest, and the first stays', () => {
    const ids = [left(), left(), left()];
    const other = openDatabase(w.tmp.file);
    let commits = 0;
    const exec = (statement: string) => {
      w.db.exec(statement);
      if (statement === 'COMMIT' && ++commits === 1) other.exec('BEGIN IMMEDIATE');
    };
    const svc = w.build({ db: { ...w.db, exec } });
    expect(svc.recover()).toBe(1);
    other.exec('ROLLBACK');
    other.close();
    expect(w.logs.map((r) => r.searchRunId)).toEqual(ids.slice(1));
    const [first] = rows();
    expectEnded(ids[0] as number, { sources: [] });
    w.clock.ms += 1_000;
    expect(svc.recover()).toBe(2);
    expect(rows()[0]).toEqual(first);
    for (const id of ids.slice(1)) expectEnded(id, { sources: [] });
  });
});

it('searches that cannot even be listed: nothing is thrown, and it is logged', () => {
  const svc = w.build();
  w.exec('ALTER TABLE search_run RENAME TO gone');
  expect(svc.recover()).toBe(0);
  expect(w.logs).toEqual([
    { level: 'error', event: 'search_recover_failed', error: expect.any(String) },
  ]);
});

it('a search this process runs is not touched beside a damaged one', () => {
  const svc = w.build();
  const started = svc.start({ input: 'Widget Pro', origin: 'user' });
  if (!started.ok) throw new Error('not started');
  const id = left();
  damage(id, 'budget_json', SECRET);
  expect(svc.recover()).toBe(1);
  expectEnded(id, { sources: [] });
  const ids = w.db.orm
    .select({ id: schema.searchRun.id, endedAt: schema.searchRun.endedAt })
    .from(schema.searchRun)
    .orderBy(asc(schema.searchRun.id))
    .all();
  expect(ids[0]).toEqual({ id: started.searchRunId, endedAt: null });
});
