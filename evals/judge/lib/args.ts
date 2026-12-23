// What a run is told on its command line, and what a dry run says of its plan.
import { parseArgs } from 'node:util';
import { GoldId } from '../../gold/lib/formats.ts';
import { UsageError } from '../../search/lib/options.ts';
import { type Batch, PARTS, projectedNanos } from './plan.ts';

/** The one model the measurement is for. It has to be typed: a run that spends has no default. */
export const MODEL = 'claude-haiku-5-5';
/** What is judged: P2-J1's sets, or the dev rows asked for with no must-have (no-must-haves.ts). */
export const ARMS = ['j1', 'no-must-haves'] as const;
export type Arm = (typeof ARMS)[number];
/** The most a run may spend, over all its invocations (fixed before any call), by arm. */
export const MAX_CAP_USD: Readonly<Record<Arm, number>> = { j1: 0.5, 'no-must-haves': 0.2 };

export interface RunOptions {
  readonly arm: Arm;
  readonly run: string;
  readonly model: string;
  readonly capNanos: number;
  readonly limit: number;
  readonly dry: boolean;
}

export function runOptions(args: readonly string[]): RunOptions {
  try {
    const { values } = parseArgs({
      args: [...args],
      options: {
        run: { type: 'string' },
        model: { type: 'string' },
        arm: { type: 'string', default: 'j1' },
        'cap-usd': { type: 'string' },
        limit: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
      },
    });
    const run = GoldId.safeParse(values.run);
    if (!run.success) throw new UsageError('--run <id> is a lower-case slug');
    if (values.model !== MODEL) throw new UsageError(`--model ${MODEL} is needed, and no other`);
    const arm = ARMS.find((a) => a === values.arm);
    if (arm === undefined) throw new UsageError(`--arm is one of ${ARMS.join(', ')}`);
    const most = MAX_CAP_USD[arm];
    const cap = values['cap-usd'] === undefined ? most : Number(values['cap-usd']);
    if (!(cap > 0 && cap <= most)) {
      throw new UsageError(`--cap-usd is above 0 and at most ${most}`);
    }
    const limit = values.limit === undefined ? Number.POSITIVE_INFINITY : Number(values.limit);
    if (values.limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) {
      throw new UsageError('--limit is a whole number above 0');
    }
    const capNanos = Math.floor(cap * 1e9);
    return { arm, run: run.data, model: values.model, capNanos, limit, dry: values['dry-run'] };
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(error instanceof Error ? error.message : 'arguments');
  }
}

/** The plan by part: batches, trials, rows of a trial, and what P2-J1's costs make of them. */
export function planText(planned: readonly Batch[], capNanos: number): string {
  const usd = (nanos: number) => `USD ${(nanos / 1e9).toFixed(6)}`;
  const cost = (some: readonly Batch[]) =>
    usd(some.reduce((sum, p) => sum + projectedNanos(p.rows.length), 0));
  const lines = PARTS.flatMap((part) => {
    const some = planned.filter((p) => p.part === part);
    if (some.length === 0) return [];
    const first = some.filter((p) => p.trial === 1);
    const rows = first.reduce((sum, p) => sum + p.rows.length, 0);
    const trials = new Set(some.map((p) => p.trial)).size;
    return [
      `${part}: ${some.length} batches in ${trials} trials, ${first.length} a trial of ${rows} rows; projected ${cost(some)}`,
    ];
  });
  return [
    ...lines,
    `${planned.length} batches in all, projected ${cost(planned)}; cap ${usd(capNanos)}`,
  ].join('\n');
}
