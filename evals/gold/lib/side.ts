// One side of a gold set's split, for scoring. Only the products on the named side are read: their
// snapshot files, and the labels of their snapshots. Nothing of the other side leaves this module.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MatchRelation } from '@agentic-dasher/shared';
import { z } from 'zod';
import {
  GoldProduct,
  ListingSnapshot,
  RelationLabel,
  SplitManifest,
  type SplitSide,
} from './formats.ts';
import { goldRelations } from './score-matcher.ts';

export interface GoldSide {
  readonly products: readonly GoldProduct[];
  /** Each labelled snapshot with its product and gold relation. */
  readonly rows: readonly {
    readonly product: GoldProduct;
    readonly snapshot: ListingSnapshot;
    readonly gold: MatchRelation;
  }[];
  /** Snapshots of the side's products that have no gold label. */
  readonly unlabelled: number;
}

export function loadSide(dir: string, side: SplitSide): GoldSide {
  const readJson = (rel: string): unknown => JSON.parse(readFileSync(join(dir, rel), 'utf8'));
  const split = SplitManifest.parse(readJson('split.json'));
  const ids = new Set(
    split.assignments
      .filter((a) => a.side === side && a.retired === undefined)
      .map((a) => a.productId),
  );
  const products = z
    .array(GoldProduct)
    .parse(readJson('products.json'))
    .filter((p) => ids.has(p.id));
  const snapshots = products.flatMap((product) => {
    const rel = join('snapshots', `${product.id}.json`);
    if (!existsSync(join(dir, rel))) return [];
    return z
      .array(ListingSnapshot)
      .parse(readJson(rel))
      .map((snapshot) => ({ product, snapshot }));
  });
  const snapshotIds = new Set(snapshots.map((s) => s.snapshot.id));
  const labels = readdirSync(join(dir, 'labels'))
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => z.array(RelationLabel).parse(readJson(join('labels', f))))
    .filter((l) => snapshotIds.has(l.snapshotId));
  const relations = goldRelations(labels);
  const rows = snapshots.flatMap((s) => {
    const gold = relations.get(s.snapshot.id);
    return gold === undefined ? [] : [{ ...s, gold }];
  });
  return { products, rows, unlabelled: snapshots.length - rows.length };
}
