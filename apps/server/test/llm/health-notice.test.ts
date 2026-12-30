// P2-H7: when a notice about the model endpoints is due, and what it says (S§5.7), as a pure
// function of what the job has stored. The job around it: health-back.test.ts, health-outage.test.ts.
import { describe, expect, it } from 'vitest';
import { type DownReason, type Member, noticeDue } from '../../src/llm/health-notice.ts';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const ROLES = ['planner', 'judge', 'chat', 'browse'];

const NAMES = 'ABCD';
/**
 * An endpoint on the server `s`; `word`: down or up as found, + when the last word told is "down",
 * - when that was told and a later notice has left it out.
 */
function member(
  id: number,
  word: 'down' | 'down+' | 'down-' | 'up' | 'up+' | 'up-',
  minutes = 0,
  over: Partial<Member> & { reason?: DownReason | null } = {},
): Member {
  const { reason = 'unreachable', ...rest } = over;
  const down = word.startsWith('down');
  const leftOut = word.endsWith('-') ? ({ leftOut: true } as const) : {};
  const told = word.endsWith('+') || word.endsWith('-');
  return {
    id,
    server: 's',
    role: ROLES[id - 1] ?? '',
    name: NAMES[id - 1] ?? '',
    state: down || told ? { down, reason, since: ago(minutes), told, ...leftOut } : null,
    seen: true,
    missedOnce: false,
    ...rest,
  };
}
/** Who a due notice says is down and who back: `1,2/3`; null when none is due. */
const due = (all: readonly Member[], backs = 0) => {
  const n = noticeDue(all, backs, NOW);
  return n === null ? null : `${n.downs.map((m) => m.id).join()}/${n.ups.map((m) => m.id).join()}`;
};

describe('when a notice is due', () => {
  it('never while all that is so has been told', () => {
    expect(due([])).toBe(null);
    expect(due([member(1, 'up'), member(2, 'down+', 600), member(3, 'up')])).toBe(null);
  });

  it('at once for the first "down" of a server, all that went down with it in one', () => {
    expect(due([member(1, 'down'), member(2, 'down'), member(3, 'up')])).toBe('1,2/');
  });

  it('after an hour for one that goes down beside one told down', () => {
    expect(due([member(1, 'down+', 90), member(2, 'down', 0)])).toBe(null);
    expect(due([member(1, 'down+', 90), member(2, 'down', 45)])).toBe(null);
    expect(due([member(1, 'down+', 90), member(2, 'down', 60)])).toBe('2/');
    // The slot an hour later may come a few seconds early.
    expect(due([member(1, 'down+', 90), member(2, 'down', 59.5)])).toBe('2/');
  });

  it('at once when the "down" is on another server', () => {
    expect(due([member(1, 'down+', 90), member(2, 'down', 0, { server: 't' })])).toBe('2/');
  });

  it('at once when the last of a server is back, all in one', () => {
    expect(due([member(1, 'up+', 0), member(2, 'up+', 30), member(3, 'up')])).toBe('/1,2');
  });

  it('after an hour for one that is back beside one still down', () => {
    expect(due([member(1, 'up+', 45), member(2, 'down+', 90)])).toBe(null);
    expect(due([member(1, 'up+', 60), member(2, 'down+', 90)])).toBe('/1');
  });

  it('says a difference that has stood for less with one that is due', () => {
    const other = { server: 't' };
    expect(due([member(1, 'down+', 90), member(2, 'down', 15), member(3, 'down', 0, other)])).toBe(
      '2,3/',
    );
  });

  it('after an hour for one that is down and that a later notice has left out', () => {
    expect(due([member(1, 'down-', 45)])).toBe(null);
    expect(due([member(1, 'down-', 60)])).toBe('1/');
    // Sooner with whatever else is told, and it is no outage that is still on.
    expect(due([member(1, 'down-', 15), member(2, 'down', 0)])).toBe('1,2/');
    // Its "back" is owed as ever: an older notice says that it is down.
    expect(due([member(1, 'up-', 0)])).toBe('/1');
  });

  it('is of nothing for one that went down and is back before it was told', () => {
    expect(due([member(1, 'down+', 90), member(2, 'up')])).toBe(null);
  });

  it('says nothing new of one this run has not looked at', () => {
    expect(due([member(1, 'down', 0, { seen: false })])).toBe(null);
    expect(due([member(1, 'up+', 0, { seen: false })])).toBe(null);
  });

  it('says no "back" of one this run could not reach', () => {
    expect(due([member(1, 'up+', 600, { missedOnce: true })])).toBe(null);
    expect(due([member(1, 'up+', 600)])).toBe('/1');
  });
});

describe('the bound on "back": the n-th within 24 hours waits until it has stood for n-1 hours', () => {
  it('holds it, and keeps it out of a notice about another', () => {
    expect(due([member(1, 'up+', 45)], 1)).toBe(null);
    expect(due([member(1, 'up+', 60)], 1)).toBe('/1');
    expect(due([member(1, 'up+', 165)], 3)).toBe(null);
    expect(due([member(1, 'up+', 180)], 3)).toBe('/1');
    expect(due([member(1, 'up+', 45), member(2, 'down', 0, { server: 't' })], 1)).toBe('2/');
  });

  it('the bound never delays a "down"', () => {
    for (const backs of [0, 1, 5, 24, 200]) {
      // The first of its server: at once, whatever was said today.
      expect(due([member(1, 'down')], backs), `${backs}`).toBe('1/');
      // Beside one told down that is still down: after its hour and no later.
      expect(due([member(1, 'down+', 90), member(2, 'down', 60)], backs), `${backs}`).toBe('2/');
    }
    // Beside one whose "back" the bound holds: that outage is over, so this one is a first.
    for (const backs of [1, 5, 24, 200]) {
      expect(due([member(1, 'up+', 30), member(2, 'down')], backs), `${backs}`).toBe('2/');
    }
    expect(due([member(1, 'up+', 600, { missedOnce: true }), member(2, 'down')])).toBe('2/');
  });
});

describe('what it says', () => {
  const text = (all: readonly Member[], backs = 0) => noticeDue(all, backs, NOW)?.text;

  it('one down, for each reason', () => {
    const says = (reason: DownReason) => text([member(1, 'down', 0, { reason })]);
    const rest = 'Model-assisted steps use rules only while it does not answer.';
    expect(says('breaker_open')).toBe(
      `The planner model "A" is down: its last calls failed. ${rest}`,
    );
    expect(says('key_unreadable')).toBe(
      `The planner model "A" is down: its stored key cannot be decrypted, so enter it again. ${rest}`,
    );
    expect(says('unreachable')).toBe(
      `The planner model "A" is down: it cannot be reached. ${rest}`,
    );
    expect(says('key_refused')).toBe(
      `The planner model "A" is down: it refused the stored key. ${rest}`,
    );
  });

  it('several down, for one reason and for more', () => {
    expect(text([member(1, 'down'), member(2, 'down'), member(3, 'down')])).toBe(
      'The planner model "A", the judge model "B" and the chat model "C" are down: they cannot be reached. Model-assisted steps use rules only while they do not answer.',
    );
    expect(text([member(1, 'down'), member(2, 'down', 0, { reason: 'breaker_open' })])).toBe(
      'The planner model "A" (it cannot be reached) and the judge model "B" (its last calls failed) are down. Model-assisted steps use rules only while they do not answer.',
    );
  });

  it('back, alone and with what is still down', () => {
    expect(text([member(1, 'up+')])).toBe('The planner model "A" is back.');
    expect(text([member(1, 'up+'), member(2, 'up+')])).toBe(
      'The planner model "A" and the judge model "B" are back.',
    );
    expect(text([member(1, 'up+', 60), member(2, 'down+', 90)])).toBe(
      'The planner model "A" is back. Still down: the judge model "B" (it cannot be reached).',
    );
  });

  it('down too, and one back, one down and one still down at once', () => {
    expect(text([member(1, 'down+', 90), member(2, 'down', 60)])).toBe(
      'The judge model "B" is down too: it cannot be reached. Still down: the planner model "A" (it cannot be reached).',
    );
    expect(text([member(1, 'up+', 60), member(2, 'down', 60), member(3, 'down+', 90)])).toBe(
      'The planner model "A" is back. The judge model "B" is down too: it cannot be reached. Still down: the chat model "C" (it cannot be reached).',
    );
  });

  it('no reason for an outage of before the reasons were kept', () => {
    expect(text([member(1, 'up+', 60), member(2, 'down+', 90, { reason: null })])).toBe(
      'The planner model "A" is back. Still down: the judge model "B".',
    );
  });

  it('a name on one line, of at most 100 characters, and never the server', () => {
    const name = `Two\nlines\u2028 and ${'x'.repeat(200)}`;
    const said = text([member(1, 'down', 0, { name, server: 'http://secret.example' })]) ?? '';
    expect(said).toBe(
      `The planner model "Two lines  and ${'x'.repeat(100 - 'Two lines  and '.length)}" is down: it cannot be reached. Model-assisted steps use rules only while it does not answer.`,
    );
    expect(said).not.toContain('secret');
  });
});
