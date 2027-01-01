// P2-H7: outages of several endpoints through the real job (S§5.7): how many notices they make, how
// each ends, a restart, a run that cannot look at an endpoint, and the notices that wait on a push
// channel. The rule alone: health-notice.test.ts. One endpoint: health-back.test.ts.
import { schema } from '@agentic-dasher/db';
import { asc, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { llmHealthJob } from '../../src/llm/index.ts';
import { recordEventInTransaction, replaceWaitingHealth } from '../../src/notify/record.ts';
import { REPLACED_AT } from '../../src/notify/store.ts';
import { seedAlertRecords } from '../notify/harness.ts';
import {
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
import { context, saidBy } from './health-sequences.ts';

let r: Rig;
afterEach(() => r?.dispose());

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const E = schema.notificationEvent;
const ROLES = ['planner', 'judge', 'chat', 'browse'] as const;
const notices = () =>
  r.db.orm.select().from(E).where(eq(E.kind, 'system')).orderBy(asc(E.id)).all();
const error = (status: number) => (): Reply => json({ error: { message: 'x' } }, status);
const health = () => {
  const { db, secrets, clock, fetch, logs } = r;
  return llmHealthJob({ db, secrets, now: clock.now, fetch, log: (l) => logs.push(l) });
};
/** Endpoints 1, 2, ... named by their role, each on the server of its letter. */
async function install(servers: string): Promise<void> {
  r = rig();
  for (const [i, letter] of [...servers].entries()) {
    const role = ROLES[i];
    const baseUrl = `http://127.0.0.1:${8080 + letter.charCodeAt(0) - 97}/v1`;
    await r.service.create(
      localEndpoint({ role, name: role, model: `${role}-1`, baseUrl }),
      signal(),
    );
  }
}
/** What is broken: the free request and the calls of a whole server, or the calls of one model. */
const broken = { servers: new Set<string>(), models: new Set<string>() };
const route = (q: Seen): Reply => {
  const letter = String.fromCharCode(97 + Number(new URL(q.url).port) - 8080);
  if (broken.servers.has(letter)) return unreachable();
  if (q.method === 'POST' && broken.models.has(String(q.body.model))) return error(503)();
  return endpoints()(q);
};
const fails = async (role: (typeof ROLES)[number], n = 3) => {
  const breaker = r.service.forRole(role)?.breaker;
  for (let i = 0; i < n; i += 1) {
    if (!(await breaker?.isOpen())) await breaker?.recordFailure('server_error');
  }
};
const works = async (role: (typeof ROLES)[number]) => {
  await r.service.forRole(role)?.breaker.recordSuccess();
};

describe('an outage of several endpoints', () => {
  /** Slots of 15 minutes from 1; `at` changes the world before a slot. What was said, by slot. */
  async function day(
    count: number,
    at: Record<number, () => unknown>,
    restarts: readonly number[] = [],
  ): Promise<string[]> {
    broken.servers.clear();
    broken.models.clear();
    r.route = route;
    let job = health();
    const said: string[] = [];
    for (let slot = 1; slot <= count; slot += 1) {
      if (restarts.includes(slot)) job = health();
      r.clock.advance(15 * MINUTE);
      await at[slot]?.();
      const before = notices().length;
      const detail = await job.handler(context());
      const now = notices().slice(before);
      expect(now.length).toBeLessThanOrEqual(1);
      expect(detail).toMatchObject({ notices: now.length });
      for (const n of now) said.push(`${slot}: ${saidBy(n.key)}`);
    }
    return said;
  }

  it('one server, refused and back: one notice of each', async () => {
    await install('aaaa');
    const said = await day(8, {
      1: () => broken.servers.add('a'),
      5: () => broken.servers.clear(),
    });
    expect(said).toEqual(['2: down 1,2,3,4', '5: up 1,2,3,4']);
  });

  it('two servers at once: one notice of each', async () => {
    await install('abb');
    const said = await day(8, {
      1: () => broken.servers.add('a').add('b'),
      5: () => broken.servers.clear(),
    });
    expect(said).toEqual(['2: down 1,2,3', '5: up 1,2,3']);
  });

  it('one that goes down later on the same server is told after an hour, and all are back in one', async () => {
    await install('aa');
    const said = await day(20, {
      1: () => {
        broken.models.add('planner-1');
        return fails('planner');
      },
      3: () => {
        broken.models.add('judge-1');
        return fails('judge');
      },
      10: () => broken.models.clear(),
    });
    expect(said).toEqual(['1: down 1', '7: down 2', '10: up 1,2']);
    expect(notices()[1]?.text).toMatch(/^The judge model "judge" is down too: .* Still down: /);
  });

  it('one whose model stays gone while the other is back is not told back, and ends by itself', async () => {
    await install('aa');
    const said = await day(20, {
      1: () => {
        broken.servers.add('a');
        broken.models.add('judge-1');
      },
      4: () => broken.servers.clear(),
      12: () => broken.models.clear(),
    });
    // The day's second "back" stands an hour first.
    expect(said).toEqual(['2: down 1,2', '8: up 1', '16: up 2']);
  });

  it('one that went down unsaid is back unsaid', async () => {
    await install('aa');
    const said = await day(16, {
      1: () => {
        broken.models.add('planner-1');
        return fails('planner');
      },
      3: () => {
        broken.models.add('judge-1');
        return fails('judge');
      },
      5: () => broken.models.delete('judge-1'),
      9: () => broken.models.clear(),
    });
    expect(said).toEqual(['1: down 1', '9: up 1']);
  });

  it('a restart before any slot changes nothing', async () => {
    const world = {
      1: () => {
        broken.models.add('planner-1');
        return fails('planner');
      },
      3: () => {
        broken.models.add('judge-1');
        return fails('judge');
      },
      9: () => broken.models.delete('planner-1'),
      16: () => broken.models.clear(),
    };
    await install('aab');
    const without = await day(24, world);
    expect(without).toEqual(['1: down 1', '7: down 2', '13: up 1', '20: up 2']);
    for (let slot = 2; slot <= 24; slot += 1) {
      r.dispose();
      await install('aab');
      expect(await day(24, world, [slot]), `before slot ${slot}`).toEqual(without);
    }
  }, 30_000);

  it('the last of an outage switched off or deleted: the others are back, and it is not named', async () => {
    for (const how of ['disable', 'remove'] as const) {
      await install('aa');
      const said = await day(12, {
        1: () => {
          broken.servers.add('a');
          broken.models.add('judge-1');
        },
        4: () => broken.servers.clear(),
        5: () => r.service[how](2),
      });
      expect(said, how).toEqual(['2: down 1,2', '5: up 1']);
      if (how === 'disable') r.dispose();
    }
  });

  const judgeFails = () => {
    broken.models.add('judge-1');
    return fails('judge');
  };
  const judgeWorks = () => {
    broken.models.delete('judge-1');
    return works('judge');
  };

  it('told down, left out of a newer notice while its "back" waits, and down again: told again', async () => {
    await install('ab');
    const said = await day(14, {
      1: judgeFails,
      2: judgeWorks,
      3: judgeFails,
      4: judgeWorks,
      5: () => {
        broken.models.add('planner-1');
        return fails('planner');
      },
      6: judgeFails,
    });
    expect(said).toEqual(['1: down 2', '2: up 2', '3: down 2', '5: down 1', '10: down 2']);
    expect(notices().at(-1)?.text).toMatch(
      /^The judge model "judge" is down too: .* Still down: the planner model "planner"/,
    );
  });

  it('told down, switched off, left out of a newer notice, on again and still down: told again', async () => {
    await install('ab');
    const said = await day(14, {
      1: judgeFails,
      2: () => r.service.disable(2),
      3: () => fails('planner'),
      4: () => works('planner'),
      5: () => r.service.enable(2, {}),
    });
    expect(said).toEqual(['1: down 2', '3: down 1', '4: up 1', '9: down 2']);
  });

  it('told down, off and on again with no notice between: not told twice, and back once it works', async () => {
    await install('ab');
    const said = await day(14, {
      1: judgeFails,
      2: () => r.service.disable(2),
      4: () => r.service.enable(2, {}),
      12: () => broken.models.clear(),
    });
    expect(said).toEqual(['1: down 2', '12: up 2']);
  });

  it('two that fail in turn, each left out of the notice about the other, are not told each time', async () => {
    await install('ab');
    const at = Object.fromEntries(
      Array.from({ length: 96 }, (_, k) => [
        k + 1,
        async () => {
          await (k % 2 === 0 ? judgeWorks() : judgeFails());
          await (k % 2 === 0 ? fails('planner') : works('planner'));
        },
      ]),
    );
    expect((await day(96, at)).length).toBeLessThanOrEqual(6);
  }, 30_000);

  for (const [how, between] of [
    ['over some runs', 4],
    ['between two runs', 0],
  ] as const) {
    it(`a "back" that waits is not said after a switch-off ${how} until a call works again`, async () => {
      await install('ab');
      const off = () => r.service.disable(2);
      const on = () => {
        broken.models.add('judge-1');
        r.service.enable(2, {});
      };
      const said = await day(26, {
        ...{ 1: judgeFails, 2: judgeWorks, 3: judgeFails, 4: judgeWorks },
        ...(between === 0 ? { 5: () => [off(), on()] } : { 5: off, [5 + between]: on }),
        18: () => broken.models.clear(),
      });
      // Its "back" is the day's second, so it stands an hour.
      expect(said).toEqual(['1: down 2', '2: up 2', '3: down 2', '22: up 2']);
    });
  }

  it('a "back" that waits goes with an endpoint that is deleted, not to a new one', async () => {
    await install('a');
    const plannerFails = () => fails('planner');
    const plannerWorks = () => works('planner');
    const said = await day(14, {
      ...{ 1: plannerFails, 2: plannerWorks, 3: plannerFails, 4: plannerWorks },
      5: async () => {
        r.service.remove(1);
        await r.service.create(localEndpoint({ role: 'planner', model: 'planner-2' }), signal());
      },
    });
    expect(said).toEqual(['1: down 1', '2: up 1', '3: down 1']);
  });

  it('gives the newest reason found, and a reason that changes is no notice of its own', async () => {
    await install('aa');
    const said = await day(12, {
      1: () => fails('planner'),
      2: () => broken.servers.add('a'),
      // The server is up again and refuses the key.
      4: () => {
        r.route = error(401);
      },
    });
    expect(said).toEqual(['1: down 1', '7: down 2']);
    expect(notices()[1]?.text).toBe(
      'The judge model "judge" is down too: it refused the stored key. Still down: the planner model "planner" (it refused the stored key).',
    );
  });

  // An endpoint that answers the probe and fails every call of a person's, a search before every
  // second slot (the review of PR 115: 32, 48 and 97 notices a day).
  for (const [calls, most] of [
    [1, 5],
    [2, 3],
    [3, 3],
  ] as const) {
    it(`at most ${most} notices in a day of ${calls} failed calls before every second slot`, async () => {
      await install('a');
      const at = Object.fromEntries(
        Array.from({ length: 48 }, (_, k) => [
          2 * k + 1,
          async () => {
            r.clock.advance(-2 * MINUTE);
            await fails('planner', calls);
            r.clock.advance(2 * MINUTE);
          },
        ]),
      );
      const said = await day(97, at);
      expect(said.length).toBeLessThanOrEqual(most);
      expect(said[0]).toMatch(/: down 1$/);
    }, 30_000);
  }
});

describe('a run that cannot look at an endpoint', () => {
  /** Rows whose breaker must be written before it is read (a clock set back), and cannot be. */
  const spoil = (where: string) => {
    r.db.exec(`UPDATE llm_endpoint SET breaker_open_until = '2099-01-01T00:00:00.000Z',
      last_failure_at = '2026-12-01T00:00:00.000Z', consecutive_failures = 3 WHERE ${where}`);
    r.db.exec(`CREATE TRIGGER spoilt BEFORE UPDATE ON llm_endpoint WHEN ${where.replace('id', 'old.id')}
      BEGIN SELECT RAISE(ABORT, 'spoilt'); END`);
  };

  it('goes on without it: the others are judged and told', async () => {
    await install('aaaa');
    r.route = error(401);
    spoil('id = 3');
    const detail = await health().handler(context());
    expect(detail).toEqual({ checked: 3, down: [1, 2, 4], notices: 1 });
    expect(notices().map((n) => saidBy(n.key))).toEqual(['down 1,2,4']);
    expect(r.logs.filter((l) => l.includes('look_failed'))).toEqual([
      'llm: health_look_failed endpoint=3 error=DrizzleQueryError',
    ]);
    // Once it can be looked at, it is told as any other.
    r.db.exec('DROP TRIGGER spoilt');
    const job = health();
    for (let i = 0; i < 5; i += 1) {
      await job.handler(context());
      r.clock.advance(15 * MINUTE);
    }
    expect(notices().map((n) => saidBy(n.key))).toEqual(['down 1,2,4', 'down 3']);
  });

  it('fails when it can look at none', async () => {
    await install('aaaa');
    r.route = error(401);
    spoil('id > 0');
    await expect(health().handler(context())).rejects.toThrow(
      'Failed query: update "llm_endpoint"',
    );
    expect(notices()).toEqual([]);
  });
});

describe('a call that worked', () => {
  const worked = (id = 1) => rowOf(r.db, id)?.workedAt ?? null;
  const at = () => new Date(r.clock.now()).toISOString();

  it('is in the row from the save on, until one fails or a run finds something', async () => {
    await install('a');
    expect(worked()).toBe(at());
    r.clock.advance(MINUTE);
    const breaker = r.service.forRole('planner')?.breaker;
    await breaker?.recordSuccess();
    expect(worked()).toBe(at());
    await breaker?.recordFailure('server_error');
    expect(worked()).toBe(null);
    await breaker?.recordSuccess();
    r.route = unreachable;
    await health().handler(context());
    expect(worked()).toBe(null);
  });

  it('that ends while a run is out is newer than what that run finds', async () => {
    await install('a');
    r.route = () => {
      r.clock.advance(MINUTE);
      void r.service.forRole('planner')?.breaker.recordSuccess();
      return json({}, 401);
    };
    const before = worked();
    await health().handler(context());
    expect(worked()).toBe(at());
    expect(worked()).not.toBe(before);
    // The next run finds the same with no call between, and that call is the older evidence.
    r.route = error(401);
    await health().handler(context());
    expect(worked()).toBe(null);
  });

  it('is "Probe again" too, if it passes', async () => {
    await install('a');
    await r.service.forRole('planner')?.breaker.recordFailure('server_error');
    r.clock.advance(MINUTE);
    r.route = error(503);
    await r.service.probe(1, signal());
    expect(worked()).toBe(null);
    r.clock.advance(MINUTE);
    r.route = endpoints();
    await r.service.probe(1, signal());
    expect(worked()).toBe(at());
  });

  it('is the save’s own probe too, and a save whose probe did not pass changes nothing', async () => {
    await install('a');
    await r.service.forRole('planner')?.breaker.recordFailure('server_error');
    r.clock.advance(MINUTE);
    await r.service.update(1, { model: 'planner-2' }, signal());
    expect(worked()).toBe(at());
    r.clock.advance(MINUTE);
    r.route = error(503);
    const then = worked();
    const { applied } = await r.service.update(1, { model: 'planner-3' }, signal());
    expect([applied, rowOf(r.db, 1)?.modelId, worked()]).toEqual([false, 'planner-2', then]);
    const { endpoint } = await r.service.create(localEndpoint({ role: 'judge' }), signal());
    expect(worked(endpoint.id)).toBe(null);
  });
});

describe('health notices that wait on a push channel', () => {
  it('are replaced by a newer one; a price alert and a notice of another kind are not', async () => {
    await install('a');
    const { db, clock } = r;
    const born = new Date(clock.now()).toISOString();
    const push = db.orm
      .insert(schema.channel)
      .values({
        ...{ profileId: 1, type: 'webhook', config: { url: 'http://127.0.0.1:9/x' } },
        ...{ secretEnc: null, name: 'Hook', createdAt: born, disabledAt: null, removedAt: null },
      })
      .returning()
      .get();
    const { watchId, listingId, observationIds } = seedAlertRecords(db);
    const record = (event: Parameters<typeof recordEventInTransaction>[1]['event']) =>
      recordEventInTransaction(db, { profileId: 1, event, now: clock.now }).event.id;
    const observationId = observationIds[0] ?? 0;
    const ids = {
      price: record({ kind: 'price_drop', key: 'price', watchId, listingId, observationId }),
      other: record({ kind: 'system', key: 'backup:1', text: 'The backup failed.' }),
      // As the job wrote them before migration 0022.
      old: record({ kind: 'system', key: `llm-endpoint:1:${born}:1:down`, text: 'Down.' }),
    };
    r.route = error(401);
    await health().handler(context());
    clock.advance(15 * MINUTE);
    const D = schema.delivery;
    const waiting = () =>
      db.orm
        .select({ eventId: D.eventId, next: D.nextAttemptAt })
        .from(D)
        .where(eq(D.channelId, push.id))
        .orderBy(asc(D.eventId))
        .all()
        .map((d) => [d.eventId, d.next === REPLACED_AT ? 'replaced' : 'waits']);
    const down = notices().at(-1)?.id;
    expect(waiting()).toEqual([
      [ids.price, 'waits'],
      [ids.other, 'waits'],
      [ids.old, 'replaced'],
      [down, 'waits'],
    ]);
    r.route = endpoints();
    await health().handler(context());
    const back = notices().at(-1);
    expect(saidBy(back?.key ?? '')).toBe('up 1');
    expect(waiting()).toEqual([
      [ids.price, 'waits'],
      [ids.other, 'waits'],
      [ids.old, 'replaced'],
      [down, 'replaced'],
      [back?.id, 'waits'],
    ]);
    // In the app nothing is taken back: every event stays in its list.
    const inApp = db.orm
      .select({ n: sql<number>`count(*)` })
      .from(D)
      .where(sql`${D.channelId} <> ${push.id} and ${D.nextAttemptAt} = ${REPLACED_AT}`)
      .get();
    expect(inApp?.n).toBe(0);
  });

  it('one that has been accepted is left as it is', async () => {
    await install('a');
    const { db, clock } = r;
    const now = new Date(clock.now()).toISOString();
    db.exec(`INSERT INTO channel (id, profile_id, type, config_json, name, created_at)
      VALUES (50, 1, 'webhook', '{"url":"http://127.0.0.1:9/x"}', 'Hook', '${now}')`);
    const event = { kind: 'system', key: 'llm-outage:x:down=1:up=', text: 'Down.' } as const;
    const first = recordEventInTransaction(db, { profileId: 1, event, now: clock.now }).event.id;
    db.exec(`UPDATE delivery SET state = 'accepted', attempts = 1, outcome = 'accepted',
      next_attempt_at = NULL, accepted_at = '${now}' WHERE channel_id = 50`);
    const next = { ...event, key: 'llm-outage:y:down=:up=1' };
    const second = recordEventInTransaction(db, { profileId: 1, event: next, now: clock.now });
    replaceWaitingHealth(db, second.event.id);
    const D = schema.delivery;
    const states = db.orm.select().from(D).where(eq(D.channelId, 50)).orderBy(asc(D.id)).all();
    expect(states.map((d) => [d.eventId, d.state, d.nextAttemptAt])).toEqual([
      [first, 'accepted', null],
      [second.event.id, 'pending', now],
    ]);
  });
});

it('a clock set back 3 s and the slot run again: a "down" that waits is not told before its hour', async () => {
  await install('aa');
  r.route = route;
  broken.servers.clear();
  broken.models.clear();
  broken.models.add('planner-1').add('judge-1');
  const job = health();
  await fails('planner');
  await job.handler(context());
  r.clock.advance(15 * MINUTE);
  await fails('judge');
  await job.handler(context());
  r.clock.advance(-3000);
  await job.handler(context());
  const said: string[] = [];
  for (let quarter = 1; quarter <= 5; quarter += 1) {
    r.clock.advance(15 * MINUTE);
    const before = notices().length;
    await job.handler(context());
    for (const n of notices().slice(before)) said.push(`${quarter}: ${saidBy(n.key)}`);
  }
  expect(notices().map((n) => saidBy(n.key))).toEqual(['down 1', 'down 2']);
  expect(said).toEqual(['4: down 2']);
});

it('a clock set back while a "down" waits for its hour: told at the next run', async () => {
  await install('aa');
  r.route = route;
  broken.servers.clear();
  broken.models.clear();
  broken.models.add('planner-1').add('judge-1');
  const job = health();
  await fails('planner');
  await job.handler(context());
  r.clock.advance(15 * MINUTE);
  await fails('judge');
  await job.handler(context());
  r.clock.advance(-10 * HOUR);
  const waited: number[] = [];
  for (let i = 0; i < 12 && notices().length < 2; i += 1) {
    r.clock.advance(15 * MINUTE);
    await job.handler(context());
    waited.push(notices().length);
  }
  expect(notices().map((n) => saidBy(n.key))).toEqual(['down 1', 'down 2']);
  expect(waited).toHaveLength(1);
  expect(rowOf(r.db, 2)?.health).toMatchObject({ down: true, told: true });
});
