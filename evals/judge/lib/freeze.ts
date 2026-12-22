// From candidates and two blind label files to the frozen rows of set A. A row stands when both
// labellers agree with how it was made on exact or not exact. The quotas are filled in a seeded
// order, so which rows are taken does not depend on anybody's choice, and what falls is counted.
import { createHash } from 'node:crypto';
import { MatchRelation } from '@agentic-dasher/shared';
import { z } from 'zod';
import { seededRank } from '../../gold/lib/seeded.ts';
import {
  type Candidates,
  type LabelFile,
  LiveBatch,
  Row,
  SHAPES,
  type Shape,
  SIZES,
} from './rows.ts';

const Two = <T extends z.ZodType>(item: T) => z.tuple([item, item]);

export const FrozenRow = Row.extend({
  /** The two labellers' relations, in the order of `labellers`. */
  labels: Two(MatchRelation),
  /** Yes only when both labellers said yes. */
  decidable: z.boolean(),
});
export type FrozenRow = z.infer<typeof FrozenRow>;

export const Frozen = z.strictObject({
  formatVersion: z.literal(1),
  seed: z.string(),
  matcherVersion: z.string(),
  labellers: Two(z.strictObject({ labellerId: z.string(), model: z.string() })),
  rows: z.array(FrozenRow),
  liveBatches: z.array(LiveBatch),
  /** Candidates that fell, by kind, and how many were offered. */
  thinned: z.record(z.string(), z.strictObject({ offered: z.int(), stood: z.int() })),
  /** Wrong rows by the shape they were made for; a shape short of its quota was filled from H4, then H6. */
  wrongByShape: z.record(z.string(), z.int()),
});
export type Frozen = z.infer<typeof Frozen>;

export class FreezeError extends Error {
  override name = 'FreezeError';
}

function labelsById(file: LabelFile, rows: readonly Row[]) {
  const wanted = new Set(rows.map((r) => r.sheetId));
  const got = new Map(file.labels.map((l) => [l.sheetId, l]));
  if (got.size !== file.labels.length) throw new FreezeError(`${file.labellerId}: an item twice`);
  const missing = [...wanted].filter((id) => !got.has(id));
  const extra = [...got.keys()].filter((id) => !wanted.has(id));
  if (missing.length > 0 || extra.length > 0) {
    throw new FreezeError(
      `${file.labellerId}: ${missing.length} items without a label, ${extra.length} not on the sheet`,
    );
  }
  return got;
}

const exactness = (relation: string) => (relation === 'exact' ? 'right' : 'wrong');

export function freeze(candidates: Candidates, files: readonly [LabelFile, LabelFile]): Frozen {
  if (files[0].labellerId === files[1].labellerId) throw new FreezeError('one labeller twice');
  const [first, second] = [
    labelsById(files[0], candidates.rows),
    labelsById(files[1], candidates.rows),
  ];
  const labelled = candidates.rows.map((r): FrozenRow => {
    const [a, b] = [first.get(r.sheetId), second.get(r.sheetId)];
    if (a === undefined || b === undefined) throw new FreezeError(`no label for ${r.sheetId}`);
    return {
      ...r,
      labels: [a.relation, b.relation],
      decidable: a.decidable === 'yes' && b.decidable === 'yes',
    };
  });
  const stands = (r: FrozenRow) => r.labels.every((l) => exactness(l) === r.truth);
  const thinned: Record<string, { offered: number; stood: number }> = {};
  for (const r of labelled.filter((x) => x.set === 'A')) {
    const t = thinned[r.kind] ?? { offered: 0, stood: 0 };
    thinned[r.kind] = { offered: t.offered + 1, stood: t.stood + (stands(r) ? 1 : 0) };
  }
  const rank = (r: FrozenRow) => seededRank(`${candidates.seed}/freeze`, r.id);
  const standing = labelled
    .filter((r) => r.set === 'A' && stands(r))
    .sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1));

  // At most `perAsk` wrong rows of one asked name, over all shapes.
  const perName = new Map<string, number>();
  const wrong: FrozenRow[] = [];
  const take = (kind: Shape, most: number) => {
    let taken = 0;
    for (const r of standing) {
      if (taken === most) break;
      const n = perName.get(r.ask.name) ?? 0;
      if (r.kind !== kind || n >= SIZES.perAsk || wrong.includes(r)) continue;
      perName.set(r.ask.name, n + 1);
      wrong.push(r);
      taken += 1;
    }
    return taken;
  };
  for (const shape of SHAPES) take(shape, SIZES.wrongPerShape);
  const total = SIZES.wrongPerShape * SHAPES.length;
  for (const shape of ['H4', 'H6'] as const) take(shape, total - wrong.length);
  if (wrong.length !== total) {
    throw new FreezeError(`${wrong.length} wrong rows stand and ${total} are needed`);
  }

  // Right rows: every opened dev row; at most 30 twins, those of asks that have wrong rows first; then
  // dev rows with an edited field, asks with wrong rows first, one an ask before a second; and only if
  // that is too few, the twins that are left.
  const asked = new Set(wrong.map((r) => r.askId));
  const of = (kind: Row['kind']) => standing.filter((r) => r.kind === kind);
  const dev = of('dev');
  const twins = of('twin').sort((x, y) => Number(asked.has(y.askId)) - Number(asked.has(x.askId)));
  const seen = new Map<string, number>();
  const fields = of('field')
    .map((row) => {
      const nth = seen.get(row.askId) ?? 0;
      seen.set(row.askId, nth + 1);
      return { row, order: nth * 2 + (asked.has(row.askId) ? 0 : 1) };
    })
    .sort((a, b) => a.order - b.order)
    .map((f) => f.row);
  const some = twins.slice(0, 30);
  const right = [...dev, ...some, ...fields, ...twins.slice(30)].slice(0, SIZES.right);
  if (right.length !== SIZES.right) {
    throw new FreezeError(`${right.length} right rows stand and ${SIZES.right} are needed`);
  }
  const wrongByShape: Record<string, number> = {};
  for (const r of wrong) wrongByShape[r.kind] = (wrongByShape[r.kind] ?? 0) + 1;
  return Frozen.parse({
    formatVersion: 1,
    seed: candidates.seed,
    matcherVersion: candidates.matcherVersion,
    labellers: files.map(({ labellerId, model }) => ({ labellerId, model })),
    rows: [...wrong, ...right, ...labelled.filter((r) => r.set === 'live')],
    liveBatches: candidates.liveBatches,
    thinned,
    wrongByShape,
  });
}

/** The frozen file's text; its sha256 stands beside it and in every run's manifest. */
export const textOf = (frozen: Frozen) => `${JSON.stringify(frozen, null, 1)}\n`;
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export function openFrozen(text: string, expected: string): Frozen {
  if (sha256(text) !== expected.trim()) {
    throw new FreezeError('the frozen rows are not the ones that were frozen');
  }
  return Frozen.parse(JSON.parse(text));
}
