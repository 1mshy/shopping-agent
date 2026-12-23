// Migration 0015: what a chat stores (S§4.2, S§5.7 "Chat tools"). Every rule the SQL states refuses a
// row that breaks it, whatever wrote it, and the store's reads use their indexes.
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../src/index.ts';
import { migratedDb, refusal, rows, seed, T0, T1 } from './fixtures.ts';

const T2 = '2026-11-18T09:00:00.000Z';
let db: Database;
beforeEach(() => {
  db = migratedDb();
  seed(db);
  db.exec(`INSERT INTO chat_conversation (id, profile_id, created_at) VALUES (1, 1, '${T0}'),
    (2, 2, '${T0}')`);
});

const literal = (v: unknown) =>
  v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`;
function insert(table: string, row: Record<string, unknown>, verb = 'INSERT') {
  const values = Object.values(row).map(literal).join(', ');
  db.exec(`${verb} INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${values})`);
}
const said = (over: Record<string, unknown> = {}) => ({
  profile_id: 1,
  conversation_id: 1,
  seq: 1,
  author: 'user',
  text: 'under $900',
  created_at: T0,
  run_id: null,
  refs_json: null,
  ...over,
});
const answered = (over: Record<string, unknown> = {}) =>
  said({
    author: 'assistant',
    text: 'Found three.',
    run_id: rows.run.id,
    refs_json: '{"searchRunIds":[1],"proposalIds":[]}',
    ...over,
  });
const proposed = (over: Record<string, unknown> = {}) => ({
  profile_id: 1,
  conversation_id: 1,
  run_id: rows.run.id,
  proposal_json: '{"kind":"create_watch"}',
  state: 'pending',
  created_at: T0,
  expires_at: T2,
  claimed_at: null,
  decided_at: null,
  outcome_json: null,
  ...over,
});
/** A row's insert with each value bound: SQL text would end at a NUL character. */
const bound = (table: string, row: Record<string, unknown>) =>
  db.orm.run(
    sql`insert into ${sql.raw(table)} (${sql.raw(Object.keys(row).join(', '))}) values (${sql.join(
      Object.values(row).map((v) => sql`${v}`),
      sql`, `,
    )})`,
  );
/** Valid JSON to SQLite, which stops reading at the NUL; JSON.parse throws on it. */
const PAST_NUL = '{"a":1}\0{';
const count = (table: string) =>
  db.orm.get<{ n: number }>(sql.raw(`select count(*) as n from ${table}`))?.n;

describe('chat_message', () => {
  it('takes a user text and an assistant text, numbered from 1', () => {
    insert('chat_message', said());
    insert('chat_message', answered({ seq: 2 }));
    // An assistant's run may have no row: the store of runs could not write it (S§4.4).
    insert('chat_message', answered({ seq: 3, run_id: null, text: '' }));
    expect(count('chat_message')).toBe(3);
  });

  it('refuses a row that breaks a rule', () => {
    insert('chat_message', said());
    const bad: [Record<string, unknown>, RegExp][] = [
      [said({ seq: 1 }), /numbered from 1 without a gap/],
      [said({ seq: 3 }), /numbered from 1 without a gap/],
      [said({ seq: 2, author: 'system' }), /CHECK/],
      [said({ seq: 2, text: '' }), /chat_message_text/],
      [said({ seq: 2, text: 'é'.repeat(8_001) }), /chat_message_text/],
      [answered({ seq: 2, text: 'é'.repeat(16_385) }), /chat_message_text/],
      [said({ seq: 2, run_id: rows.run.id }), /chat_message_author/],
      [said({ seq: 2, refs_json: '{}' }), /chat_message_author/],
      [answered({ seq: 2, refs_json: null }), /chat_message_author/],
      [answered({ seq: 2, refs_json: '[]' }), /CHECK/],
      [said({ seq: 2, created_at: '2026-11-17' }), /CHECK/],
      // Another profile's conversation, or its run.
      [said({ seq: 1, conversation_id: 2 }), /FOREIGN KEY/],
      [answered({ seq: 1, conversation_id: 2, profile_id: 2 }), /FOREIGN KEY/],
    ];
    for (const [row, why] of bad) {
      expect(
        refusal(() => insert('chat_message', row)),
        JSON.stringify(row).slice(0, 200),
      ).toMatch(why);
    }
    expect(count('chat_message')).toBe(1);
    insert('chat_message', said({ seq: 2, text: '🛒'.repeat(8_000) }));
    insert('chat_message', answered({ seq: 3, text: '🛒'.repeat(16_384) }));
  });

  it('counts the whole of a text: a NUL character, where SQLite stops counting, is refused', () => {
    const text = `x\0${'y'.repeat(9_000)}`;
    const add = () =>
      db.orm.run(sql`insert into chat_message (profile_id, conversation_id, seq, author, text,
        created_at) values (1, 1, 1, 'user', ${text}, ${T0})`);
    expect(refusal(add)).toMatch(/CHECK/);
  });

  it('refuses refs with a NUL character, which json_valid passes and JSON.parse throws on', () => {
    expect(db.orm.get(sql`select json_valid(${PAST_NUL}) as ok`)).toEqual({ ok: 1 });
    expect(() => JSON.parse(PAST_NUL)).toThrow();
    expect(refusal(() => bound('chat_message', answered({ refs_json: PAST_NUL })))).toMatch(
      /CHECK/,
    );
    bound('chat_message', answered({ refs_json: '{"a":"\\u0000"}' }));
  });

  it('is append-only: no update, no replace, no delete while its conversation exists', () => {
    insert('chat_message', { id: 5, ...said() });
    for (const set of [
      "text = 'under $1'",
      "author = 'assistant'",
      'seq = 2',
      'conversation_id = 2',
      `created_at = '${T1}'`,
    ]) {
      expect(
        refusal(() => db.exec(`UPDATE chat_message SET ${set}`)),
        set,
      ).toMatch(/append-only/);
    }
    const again = { id: 5, ...said({ seq: 2, text: 'other' }) };
    expect(refusal(() => insert('chat_message', again, 'INSERT OR REPLACE'))).toMatch(/replaced/);
    expect(refusal(() => insert('chat_message', said(), 'INSERT OR REPLACE'))).toMatch(
      /without a gap/,
    );
    expect(refusal(() => db.exec('DELETE FROM chat_message'))).toMatch(/kept while/);
    expect(db.orm.get(sql`select text from chat_message`)).toEqual({ text: 'under $900' });
  });
});

describe('chat_proposal', () => {
  const at = { claimed_at: T1, decided_at: T1 };
  const move = (id: number, set: string) =>
    db.exec(`UPDATE chat_proposal SET ${set} WHERE id = ${id}`);

  it('refuses a row that breaks a rule', () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [proposed({ state: 'applied', ...at, outcome_json: '{}' }), /starts pending/],
      [proposed({ proposal_json: '[]' }), /CHECK/],
      [proposed({ expires_at: T0 }), /chat_proposal_times/],
      [proposed({ claimed_at: T1 }), /chat_proposal_state/],
      [proposed({ decided_at: T1 }), /chat_proposal_state/],
      [proposed({ outcome_json: '{}' }), /chat_proposal_state/],
      [proposed({ conversation_id: 2 }), /FOREIGN KEY/],
      [proposed({ conversation_id: 2, profile_id: 2 }), /FOREIGN KEY/],
    ];
    for (const [row, why] of bad) {
      expect(
        refusal(() => insert('chat_proposal', row)),
        JSON.stringify(row),
      ).toMatch(why);
    }
    insert('chat_proposal', proposed());
    insert('chat_proposal', proposed({ run_id: null }));
  });

  it('refuses a proposal or an outcome with a NUL character, as refs', () => {
    expect(refusal(() => bound('chat_proposal', proposed({ proposal_json: PAST_NUL })))).toMatch(
      /CHECK/,
    );
    insert('chat_proposal', { id: 1, ...proposed() });
    move(1, `state = 'applying', claimed_at = '${T1}'`);
    const end = (outcome: string) => () =>
      db.orm.run(sql`update chat_proposal set state = 'applied', decided_at = ${T1},
        outcome_json = ${outcome} where id = 1`);
    expect(refusal(end(PAST_NUL))).toMatch(/CHECK/);
    end('{"a":1}')();
  });

  it('moves only along its states, and a decided one never again', () => {
    const states = {
      applying: `state = 'applying', claimed_at = '${T1}'`,
      dismissed: `state = 'dismissed', decided_at = '${T1}'`,
      expired: `state = 'expired', decided_at = '${T1}'`,
      applied: `state = 'applied', decided_at = '${T1}', outcome_json = '{"watchId":1}'`,
      refused: `state = 'refused', decided_at = '${T1}', outcome_json = '{"refusalCode":"x"}'`,
      interrupted: `state = 'interrupted', decided_at = '${T1}'`,
      pending: "state = 'pending', claimed_at = NULL, decided_at = NULL, outcome_json = NULL",
    } as const;
    type State = keyof typeof states;
    const allowed: Record<State, State[]> = {
      pending: ['applying', 'dismissed', 'expired'],
      applying: ['applied', 'refused', 'interrupted'],
      dismissed: [],
      expired: [],
      applied: [],
      refused: [],
      interrupted: [],
    };
    const path: Record<State, State[]> = {
      pending: [],
      applying: ['applying'],
      dismissed: ['dismissed'],
      expired: ['expired'],
      applied: ['applying', 'applied'],
      refused: ['applying', 'refused'],
      interrupted: ['applying', 'interrupted'],
    };
    let id = 0;
    for (const from of Object.keys(states) as State[]) {
      for (const to of Object.keys(states) as State[]) {
        id += 1;
        insert('chat_proposal', { id, ...proposed() });
        for (const step of path[from]) move(id, states[step]);
        const go = () => move(id, states[to]);
        if (allowed[from].includes(to)) go();
        else expect(refusal(go), `${from} -> ${to}`).toMatch(/moves only/);
      }
    }
  });

  it('keeps when it was claimed, and how a decided one ended', () => {
    const early = '2026-11-17T08:00:00.000Z';
    insert('chat_proposal', { id: 1, ...proposed() });
    move(1, `state = 'applying', claimed_at = '${T1}'`);
    const ends = {
      applied: `state = 'applied', decided_at = '${T2}', outcome_json = '{"watchId":1}'`,
      refused: `state = 'refused', decided_at = '${T2}', outcome_json = '{"refusalCode":"x"}'`,
      interrupted: `state = 'interrupted', decided_at = '${T2}'`,
    };
    for (const [end, set] of Object.entries(ends)) {
      for (const at of [T0, T2, early]) {
        expect(
          refusal(() => move(1, `${set}, claimed_at = '${at}'`)),
          `${end} ${at}`,
        ).toMatch(/never changes/);
      }
    }
    move(1, ends.applied);
    // No column of it moves, whether the update names the state or not.
    for (const set of [
      `outcome_json = '{"watchId":2}'`,
      `decided_at = '${T1}'`,
      `state = 'applied', outcome_json = '{"watchId":2}'`,
    ]) {
      expect(
        refusal(() => move(1, set)),
        set,
      ).toMatch(/moves only/);
    }
  });

  it('has its times in order: made, claimed by its expiry, decided', () => {
    const early = '2026-11-17T08:00:00.000Z';
    const afterExpiry = '2026-11-18T09:00:00.001Z';
    expect([early < T0, T0 < T1, T1 < T2, T2 < afterExpiry]).toEqual([true, true, true, true]);
    const fresh = (id: number) => {
      insert('chat_proposal', { id, ...proposed() });
      return id;
    };
    const claim = (id: number, at: string) => move(id, `state = 'applying', claimed_at = '${at}'`);
    const outOfOrder = (go: () => void, why: string) =>
      expect(refusal(go), why).toMatch(/chat_proposal_times/);
    const one = fresh(1);
    outOfOrder(() => claim(one, early), 'claimed before it was made');
    outOfOrder(() => claim(one, afterExpiry), 'claimed after its expiry');
    outOfOrder(
      () => move(one, `state = 'dismissed', decided_at = '${early}'`),
      'decided before it was made',
    );
    claim(one, T1);
    outOfOrder(
      () => move(one, `state = 'interrupted', decided_at = '${T0}'`),
      'decided before it was claimed',
    );
    move(one, `state = 'interrupted', decided_at = '${T1}'`);
    // Each bound itself is allowed.
    claim(fresh(2), T0);
    claim(fresh(3), T2);
    move(fresh(4), `state = 'dismissed', decided_at = '${T0}'`);
  });

  it('keeps what was proposed, for whom and until when', () => {
    insert('chat_proposal', { id: 7, ...proposed() });
    for (const set of [
      "proposal_json = '{}'",
      'profile_id = 2',
      'conversation_id = 2',
      'run_id = NULL',
      `created_at = '${T1}'`,
      `expires_at = '2027-11-18T09:00:00.000Z'`,
      'id = 8',
      // SQLite does not count this as an update of the column `id`.
      'rowid = 8',
    ]) {
      const claim = `state = 'applying', claimed_at = '${T1}', ${set}`;
      expect(
        refusal(() => move(7, claim)),
        set,
      ).toMatch(/never changes/);
    }
    const again = { id: 7, ...proposed() };
    expect(refusal(() => insert('chat_proposal', again, 'INSERT OR REPLACE'))).toMatch(/replaced/);
    expect(refusal(() => db.exec('DELETE FROM chat_proposal'))).toMatch(/kept while/);
  });
});

describe('chat_conversation', () => {
  it('takes its messages and proposals with it, and nothing else', () => {
    insert('chat_message', said());
    insert('chat_message', answered({ seq: 2 }));
    insert('chat_proposal', proposed());
    insert('chat_message', said({ conversation_id: 2, profile_id: 2 }));
    db.exec('DELETE FROM chat_conversation WHERE id = 1');
    expect([count('chat_conversation'), count('chat_message'), count('chat_proposal')]).toEqual([
      1, 1, 0,
    ]);
    expect(count('run')).toBe(1);
  });

  it('never changes: an update that would take another’s id deletes nothing', () => {
    // Conversation 3 holds nothing, so no foreign key would stop its id from changing.
    insert('chat_conversation', { id: 3, profile_id: 2, created_at: T0 });
    insert('chat_message', said());
    const all = () =>
      JSON.stringify([
        db.orm.all(sql`select * from chat_conversation`),
        db.orm.all(sql`select * from chat_message`),
      ]);
    const before = all();
    for (const verb of ['UPDATE', 'UPDATE OR REPLACE', 'UPDATE OR IGNORE']) {
      for (const set of [
        'id = 1',
        'id = 9',
        // SQLite does not count this as an update of the column `id`.
        'rowid = 1',
        'rowid = 9',
        'profile_id = 1',
        `created_at = '${T1}'`,
      ]) {
        const change = `${verb} chat_conversation SET ${set} WHERE id = 3`;
        expect(
          refusal(() => db.exec(change)),
          change,
        ).toMatch(/conversation never changes/);
      }
    }
    expect(all()).toBe(before);
  });

  it('stays while one of its proposals is being applied, by raw SQL too', () => {
    insert('chat_message', said());
    insert('chat_proposal', { id: 1, ...proposed() });
    insert('chat_proposal', { id: 2, ...proposed() });
    // Another conversation's changes nothing here.
    insert('chat_proposal', {
      id: 3,
      ...proposed({ conversation_id: 2, profile_id: 2, run_id: null }),
    });
    const set = (id: number, to: string) =>
      db.exec(`UPDATE chat_proposal SET ${to} WHERE id = ${id}`);
    const claim = `state = 'applying', claimed_at = '${T1}'`;
    set(3, claim);
    set(1, claim);
    const remove = () => db.exec('DELETE FROM chat_conversation WHERE id = 1');
    expect(refusal(remove)).toMatch(/being applied/);
    expect([count('chat_conversation'), count('chat_message'), count('chat_proposal')]).toEqual([
      2, 1, 3,
    ]);
    // Once it is decided it goes with its conversation, and so does one that waits.
    set(1, `state = 'interrupted', decided_at = '${T1}'`);
    remove();
    expect([count('chat_conversation'), count('chat_message'), count('chat_proposal')]).toEqual([
      1, 0, 1,
    ]);
  });

  it('is never replaced, and an id is never used again', () => {
    insert('chat_message', said());
    const again = { id: 1, profile_id: 1, created_at: T1 };
    expect(refusal(() => insert('chat_conversation', again, 'INSERT OR REPLACE'))).toMatch(
      /replaced/,
    );
    // A card left open on a deleted conversation must not name a later proposal.
    insert('chat_proposal', { id: 9, ...proposed() });
    db.exec('DELETE FROM chat_conversation');
    insert('chat_conversation', { profile_id: 1, created_at: T1 });
    expect(db.orm.get(sql`select id from chat_conversation`)).toEqual({ id: 3 });
    insert('chat_proposal', proposed({ conversation_id: 3 }));
    expect(db.orm.get(sql`select id from chat_proposal`)).toEqual({ id: 10 });
  });
});

describe('an id', () => {
  it('is a positive safe integer, so no raw row stops the later ones', () => {
    insert('chat_message', said());
    insert('chat_proposal', proposed());
    const rowsWith = (id: string): [string, string, string][] => [
      ['chat_conversation', 'id, profile_id, created_at', `${id}, 1, '${T0}'`],
      [
        'chat_message',
        'id, profile_id, conversation_id, seq, author, text, created_at',
        `${id}, 1, 1, 2, 'user', 'x', '${T0}'`,
      ],
      [
        'chat_proposal',
        'id, profile_id, conversation_id, proposal_json, state, created_at, expires_at',
        `${id}, 1, 1, '{}', 'pending', '${T0}', '${T2}'`,
      ],
    ];
    for (const id of ['-1', '0', '9007199254740992', '9007199254740993', '9223372036854775807']) {
      for (const [table, columns, values] of rowsWith(id)) {
        expect(
          refusal(() => db.exec(`INSERT INTO ${table} (${columns}) VALUES (${values})`)),
          `${table} ${id}`,
          // On the AUTOINCREMENT tables a trigger refuses a large one before the CHECK (0016).
        ).toMatch(/CHECK|id is at most 2\^53 - 1/);
      }
    }
    // The next ids are as if nothing had been tried.
    insert('chat_conversation', { profile_id: 1, created_at: T0 });
    insert('chat_message', said({ seq: 2 }));
    insert('chat_proposal', proposed());
    const last = (table: string) =>
      db.orm.get(sql.raw(`select max(id) as id, count(*) as n from ${table}`));
    expect(last('chat_conversation')).toEqual({ id: 3, n: 3 });
    expect(last('chat_message')).toEqual({ id: 2, n: 2 });
    expect(last('chat_proposal')).toEqual({ id: 2, n: 2 });
  });
});

describe('the reads the store makes', () => {
  const plan = (query: string) =>
    db.orm
      .all<{ detail: string }>(sql.raw(`explain query plan ${query}`))
      .map((p) => p.detail)
      .join(' ');

  it('seek a conversation’s messages in order and a profile’s pending proposals', () => {
    const messages = plan('select * from chat_message where conversation_id = 1 order by seq');
    expect(messages).toMatch(/SEARCH chat_message USING INDEX .*conversation_id=\?/);
    expect(messages).not.toMatch(/TEMP B-TREE/);
    expect(
      plan(`select count(*) from chat_proposal where profile_id = 1 and state = 'pending'
        and expires_at >= '${T0}'`),
    ).toMatch(/SEARCH chat_proposal .*chat_proposal_pending_idx .*profile_id=\? AND expires_at>/);
    expect(plan('select * from chat_proposal where conversation_id = 1 order by id')).toMatch(
      /SEARCH chat_proposal USING INDEX chat_proposal_conversation_idx/,
    );
  });
});
