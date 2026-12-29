// The arm for an ask with no must-have: what it asks, what it counts, and that a run of it stays
// apart from P2-J1's. No network and no model.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MatchRelation } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { armOf, checkManifest, loadNoMustHaves, type Manifest } from '../lib/files.ts';
import {
  buildNoMustHaves,
  type NoMustPlan,
  type NoMustRow,
  noMustReport,
  noMustText,
  planNoMustHaves,
  scoreNoMust,
} from '../lib/no-must-haves.ts';
import { BatchRecord } from '../lib/step.ts';
import { DEV, record } from './fixtures.ts';

const ask = { name: 'Acme ZX4400', brand: 'Acme', model: 'ZX4400', mustHave: [] };
const row = (id: string, part: NoMustRow['part'], gold: MatchRelation, askId = 'x'): NoMustRow => ({
  ...{ id, askId, ask, gold, part },
  listing: { title: id, brand: 'Acme', mpn: null, gtin: null, variant: {} },
});
const ROWS = [
  row('id', 'identifier', 'exact'),
  row('r1', 'rules_exact', 'exact'),
  row('r2', 'rules_exact', 'exact'),
  row('v', 'rules_exact', 'variant'),
  row('w', 'rules_exact', 'other_model'),
  row('u', 'unknown', 'exact'),
  row('o', 'opened', 'other_line'),
  row('no', 'rejected', 'exact'),
];

describe('the rows and batches of the arm', () => {
  it('are the dev rows with no must-have in the ask, chosen and ordered by the search', async () => {
    const { rows, planned, left, sha } = await loadNoMustHaves();
    expect(rows).toEqual(buildNoMustHaves(DEV));
    expect(rows.every((r) => r.ask.mustHave.length === 0)).toBe(true);
    const rules = rows.filter((r) => r.part === 'rules_exact');
    expect([rules.length, rules.filter((r) => r.gold === 'exact').length]).toEqual([112, 61]);

    const first = planned.filter((p) => p.trial === 1);
    const sent = first.flatMap((p) => p.rows.map((r) => r.id));
    expect(new Set(sent).size).toBe(sent.length);
    const due = rows.filter((r) => ['rules_exact', 'unknown', 'opened'].includes(r.part));
    expect([...sent, ...left].sort()).toEqual(due.map((r) => r.id).sort());
    expect(Math.max(...first.map((p) => p.rows.length))).toBeLessThanOrEqual(15);
    expect(planned).toHaveLength(3 * first.length);
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
  });

  it('count a row the search gives no place, and do not judge it', async () => {
    const plan = await planNoMustHaves(ROWS, async (_, rows) =>
      rows.map((r) => r.id).filter((id) => id !== 'o'),
    );
    expect(plan.left).toEqual(['o']);
    expect(plan.planned[0]).toMatchObject({ key: 'no_must_haves/x#1', trial: 1 });
    expect(plan.planned[0]?.rows.map((r) => r.id)).toEqual(['r1', 'r2', 'v', 'w', 'u']);
    const text = noMustText(ROWS, plan);
    expect(text).toContain('exact by title rules: 4 (2 gold exact), 4 sent');
    expect(text).toContain('given no place (more than a search judges): 1 (o)');
  });
});

describe('the figures of the arm', () => {
  it('are the rules alone with no verdict: every exact of theirs stands', () => {
    expect(scoreNoMust(ROWS, new Map())).toMatchObject({
      precision: { k: 3, n: 5 },
      recall: { k: 3, n: 5 },
      variants: 1,
      ...{ wrongRemoved: { k: 0, n: 1 }, variantsRemoved: { k: 0, n: 1 } },
      ...{ rightLost: { k: 0, n: 2 }, gained: { k: 0, n: 0 }, stand: 4 },
    });
  });

  it('keep only what the judge confirms, count a variant apart, and let an unanswered row stand', () => {
    const said = new Map<string, MatchRelation | null>([
      ['r1', 'exact'],
      ['r2', 'unknown'],
      ['v', 'exact'],
      ['w', null],
      ['u', 'exact'],
      ['o', 'other_line'],
    ]);
    expect(scoreNoMust(ROWS, said)).toMatchObject({
      // id, r1 and u of id, r1, v, w and u.
      precision: { k: 3, n: 5 },
      recall: { k: 3, n: 5 },
      variants: 1,
      ...{ wrongRemoved: { k: 0, n: 1 }, variantsRemoved: { k: 0, n: 1 } },
      ...{ rightLost: { k: 1, n: 2 }, gained: { k: 1, n: 1 }, stand: 1 },
    });
    const all = new Map(said).set('w', 'other_model').set('v', 'variant');
    expect(scoreNoMust(ROWS, all)).toMatchObject({
      ...{ precision: { k: 3, n: 3 }, variants: 0, stand: 0 },
      ...{ wrongRemoved: { k: 1, n: 1 }, variantsRemoved: { k: 1, n: 1 } },
    });
  });

  it('are read from whole trials only, and from no other run', async () => {
    const plan: NoMustPlan = await planNoMustHaves(ROWS, async (_, rows) => rows.map((r) => r.id));
    const [first] = plan.planned;
    if (first === undefined) throw new Error('no batch');
    const one = BatchRecord.parse(
      record({ key: first.key, part: 'no_must_haves', rows: first.rows.map((r) => r.id) }),
    );
    const none = { batches: 0, probes: 0 };
    const text = noMustReport(ROWS, plan, [one], none);
    expect(text).toContain('1 of 3 batches recorded');
    expect(text).toContain('\nJudge prompt: search-judge-1\n');
    const [, second] = plan.planned;
    const two = { ...one, key: second?.key ?? '', trial: 2, promptVersions: ['search-judge-2'] };
    expect(noMustReport(ROWS, plan, [two, one], none)).toContain(
      '\nJudge prompt: search-judge-1, search-judge-2\n',
    );
    expect(text).toContain('the rules alone: exact rows right 3/5');
    expect(text).toContain('trial 1: exact rows right 4/7');
    expect(text).toContain('trial 2: not whole, no figure is read');
    expect(text).toContain('not a gate figure');
    expect(() => noMustReport(ROWS, plan, [{ ...one, key: 'B/x#1' }], none)).toThrow('B/x#1');
  });
});

it('a run of the arm is not gone on with as one of P2-J1, nor the other way', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasher-judge-arm-'));
  const manifest: Omit<Manifest, 'endpoint' | 'arm'> = {
    ...{ formatVersion: 1, runId: 'x', createdAt: 'now', commit: 'c', rowsSha256: 's', model: 'm' },
    ...{ matcherVersion: 'v', promptVersion: 'p', effort: 'medium', capNanos: 1 },
  };
  const arm = { ...manifest, rowsSha256: 't', arm: 'no-must-haves' as const };
  try {
    checkManifest(join(dir, 'a'), arm, null);
    expect(armOf(join(dir, 'a'))).toBe('no-must-haves');
    expect(() => checkManifest(join(dir, 'a'), manifest, null)).toThrow('rowsSha256');
    checkManifest(join(dir, 'b'), manifest, null);
    expect(armOf(join(dir, 'b'))).toBe('j1');
    expect(() => checkManifest(join(dir, 'b'), arm, null)).toThrow('arm');
    // Nor under another prompt.
    const prompt = { ...manifest, promptVersion: 'q' };
    expect(() => checkManifest(join(dir, 'b'), prompt, null)).toThrow('another promptVersion');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
