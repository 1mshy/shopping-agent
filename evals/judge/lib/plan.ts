// What is sent, in what order: set A in batches of one asked product and again one row at a time,
// set B in each product's own company, and the live batches as recorded. Within a batch the rows stand
// as the search itself would send them (selection.ts). Trial 1 of everything comes before any repeat,
// so a run that stops early still holds the figures' trial.
import { seededRandom, shuffled } from '../../gold/lib/seeded.ts';
import type { BRow } from './candidates.ts';
import type { Frozen } from './freeze.ts';
import type { Ask, Listing } from './rows.ts';
import type { Select } from './selection.ts';

/** The last is the arm of its own (no-must-haves.ts). */
export const PARTS = ['A', 'alone', 'B', 'live', 'no_must_haves'] as const;
export type Part = (typeof PARTS)[number];
/** Fixed before any call. */
export const TRIALS: Readonly<Record<Part, number>> = {
  ...{ A: 3, alone: 1, B: 3, live: 3 },
  no_must_haves: 3,
};

export interface Batch {
  readonly key: string;
  readonly part: Part;
  readonly trial: number;
  readonly ask: Ask;
  readonly rows: readonly { readonly id: string; readonly listing: Listing }[];
}

export type Group = Pick<Batch, 'part' | 'ask' | 'rows'> & { readonly name: string };

export function grouped(
  part: Part,
  rows: readonly { id: string; askId: string; ask: Ask; listing: Listing }[],
): Group[] {
  const by = new Map<string, Group & { rows: { id: string; listing: Listing }[] }>();
  for (const { id, askId, ask, listing } of rows) {
    const group = by.get(askId) ?? { part, name: askId, ask, rows: [] };
    if (JSON.stringify(group.ask) !== JSON.stringify(ask)) throw new Error(`${askId}: two asks`);
    group.rows.push({ id, listing });
    by.set(askId, group);
  }
  return [...by.values()];
}

/** A group's rows as the search sends them, and those it leaves out. */
export async function asSent(group: Group, select: Select) {
  const sent = await select(group.ask, group.rows);
  const rows = new Map(group.rows.map((r) => [r.id, r]));
  return {
    group: { ...group, rows: sent.flatMap((id) => rows.get(id) ?? []) },
    left: group.rows.map((r) => r.id).filter((id) => !sent.includes(id)),
  };
}

/** Every group in every trial of its part, trial 1 of all of them first. */
export const inTrials = (groups: readonly Group[]): Batch[] =>
  [1, 2, 3].flatMap((trial) =>
    groups
      .filter((g) => trial <= TRIALS[g.part])
      .map(({ name, ...g }) => ({ ...g, key: `${g.part}/${name}#${trial}`, trial })),
  );

export async function planBatches(
  frozen: Frozen,
  b: readonly BRow[],
  select: Select,
): Promise<Batch[]> {
  const a = frozen.rows.filter((r) => r.set === 'A');
  const live = new Map(frozen.rows.filter((r) => r.set === 'live').map((r) => [r.id, r]));
  const inOrder = async (some: readonly Group[]) => {
    const out: Group[] = [];
    for (const g of some) {
      const { group, left } = await asSent(g, select);
      if (left.length > 0) throw new Error(`${left[0]}: no search sends it to the judge`);
      out.push(group);
    }
    return out;
  };
  const groups: Group[] = [
    ...(await inOrder(
      grouped('A', a).map((g) => ({
        ...g,
        rows: shuffled(g.rows, seededRandom(`${frozen.seed}/batch/${g.name}`)),
      })),
    )),
    // One row has no order, and that a search sends it is asked above.
    ...a.map(({ id, ask, listing }) => ({
      part: 'alone' as const,
      name: id,
      ask,
      rows: [{ id, listing }],
    })),
    ...(await inOrder(grouped('B', b))),
    ...(await inOrder(
      frozen.liveBatches.map((l) => {
        const rows = l.pairs.map((id) => live.get(id));
        const ask = rows[0]?.ask;
        if (ask === undefined || rows.includes(undefined))
          throw new Error(`${l.key}: no such pair`);
        return {
          part: 'live' as const,
          name: l.key,
          ask,
          rows: rows.flatMap((r) => (r === undefined ? [] : [{ id: r.id, listing: r.listing }])),
        };
      }),
    )),
  ];
  return inTrials(groups);
}

/**
 * What a batch of this size cost in P2-J1's own run (list price, nano-dollars): the highest of the
 * medians of the sizes in its band. Before that run these were spike D's figures, of another prompt.
 */
export function projectedNanos(size: number): number {
  if (size === 1) return 300_000;
  if (size <= 3) return 478_000;
  if (size <= 5) return 761_000;
  return size <= 10 ? 1_023_000 : 1_364_000;
}
