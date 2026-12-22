// What an invocation of the runner may do, decided before anything is contacted: its arguments, the
// queries it selects, the held-out lock and the spend guard. Pure, so the tests reach all of it.
import { parseArgs } from 'node:util';
import { worstCaseCost } from '@agentic-dasher/llm';
import type { EndpointPrices } from '@agentic-dasher/shared';
import { GoldId } from '../../gold/lib/formats.ts';
import { LIMITS } from './graders.ts';
import type { SampleSize, SampleSizes } from './review.ts';
import { MARKETS, type SearchQuery, type SearchSet } from './set.ts';

export const USAGE = `usage: node [--env-file=<.env>] evals/search/run.ts --run <id> (--model <id> | --rules-only) [options]
  --split dev|heldout      default dev; heldout also needs --spend-heldout
  --products a,b           product ids of the split (default: all of it)
  --markets CA,US,DE       default: all three
  --trials <n>             trials per (product, market), default 3
  --cap-usd <n>            model spend cap of this invocation, default 1.00
  --max-searches <n>       searches this invocation may start, default 30
  --pace-ms <n>            pause between two searches, default 5000 (searches never overlap)
  --identity-sample <n|all>  listings to label for identity precision
  --price-sample <n|all>   offers to label for price correctness
                           (default for both: the review file's own, else 50)
  --keep-query-cache       carry the 24 h web-search cache from one search to the next
  --no-engine-wait         do not wait for the search engines' token buckets to refill
  --no-web-search          run without SEARXNG_URL
  --cancel-after-ms <n>    cancel every search after n ms
  --allow-dirty            run on local changes that are not committed
  --allow-unknown-cost     run a model whose price is not known: no money cap is then enforced
  --spend-heldout-again    run the held-out split under a second run id
  --dry-run                print the plan and contact nothing
environment: CLAUDE_API_KEY (with --model), SEARXNG_URL`;

export interface Options {
  readonly run: string;
  /** Null: rules only, no model step. */
  readonly model: string | null;
  readonly split: 'dev' | 'held_out';
  readonly products: readonly string[] | null;
  readonly markets: readonly string[];
  readonly trials: number;
  readonly capNanos: number;
  readonly maxSearches: number;
  readonly paceMs: number;
  /** Only the sizes that were given. */
  readonly samples: Partial<SampleSizes>;
  readonly keepQueryCache: boolean;
  readonly engineWait: boolean;
  readonly webSearch: boolean;
  readonly cancelAfterMs: number | null;
  readonly allowDirty: boolean;
  readonly allowUnknownCost: boolean;
  readonly heldOutAgain: boolean;
  readonly dryRun: boolean;
}

export class UsageError extends Error {
  override name = 'UsageError';
}

const list = (text: string) =>
  text
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');

function whole(name: string, text: string, min: number): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || text.trim() === '') {
    throw new UsageError(`--${name} is a whole number of at least ${min}`);
  }
  return value;
}

/** The sizes given of the two label samples; one not given is left out. */
export function parseSamples(
  identity: string | undefined,
  price: string | undefined,
): Partial<SampleSizes> {
  const size = (name: string, text: string): SampleSize =>
    text === 'all' ? 'all' : whole(name, text, 1);
  return {
    ...(identity === undefined ? {} : { identity: size('identity-sample', identity) }),
    ...(price === undefined ? {} : { price: size('price-sample', price) }),
  };
}

export function parseOptions(argv: readonly string[]): Options {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        run: { type: 'string' },
        model: { type: 'string' },
        'rules-only': { type: 'boolean' },
        split: { type: 'string', default: 'dev' },
        'spend-heldout': { type: 'boolean' },
        products: { type: 'string' },
        markets: { type: 'string' },
        trials: { type: 'string', default: '3' },
        'cap-usd': { type: 'string', default: '1.00' },
        'max-searches': { type: 'string', default: '30' },
        'pace-ms': { type: 'string', default: '5000' },
        'identity-sample': { type: 'string' },
        'price-sample': { type: 'string' },
        'keep-query-cache': { type: 'boolean' },
        'no-engine-wait': { type: 'boolean' },
        'no-web-search': { type: 'boolean' },
        'cancel-after-ms': { type: 'string' },
        'allow-dirty': { type: 'boolean' },
        'allow-unknown-cost': { type: 'boolean' },
        'spend-heldout-again': { type: 'boolean' },
        'dry-run': { type: 'boolean' },
      },
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : 'arguments');
  }
  const text = (name: string) => values[name] as string | undefined;
  const on = (name: string) => values[name] === true;
  const run = text('run') ?? '';
  if (!GoldId.safeParse(run).success) throw new UsageError('--run <id> is a lower-case slug');
  const model = text('model')?.trim() || null;
  if ((model === null) !== on('rules-only')) {
    throw new UsageError('give --model <id>, or --rules-only, and not both');
  }
  const split = text('split');
  if (split !== 'dev' && split !== 'heldout') throw new UsageError('--split is dev or heldout');
  if (split === 'heldout' && !on('spend-heldout')) {
    throw new UsageError(
      'the held-out products are spent once, after the judge is frozen: --split heldout needs --spend-heldout too',
    );
  }
  if (split === 'dev' && (on('spend-heldout') || on('spend-heldout-again'))) {
    throw new UsageError('--spend-heldout and --spend-heldout-again go with --split heldout');
  }
  const known = MARKETS.map((m) => m.country);
  const markets = text('markets') === undefined ? known : list(text('markets') as string);
  if (markets.length === 0 || markets.some((m) => !known.includes(m))) {
    throw new UsageError(`--markets are among ${known.join(', ')}`);
  }
  const products = text('products') === undefined ? null : list(text('products') as string);
  if (products?.length === 0) throw new UsageError('--products names no product');
  const cap = Number(text('cap-usd'));
  if (!Number.isFinite(cap) || cap <= 0) throw new UsageError('--cap-usd is a positive amount');
  const cancel = text('cancel-after-ms');
  return {
    run,
    model,
    split: split === 'heldout' ? 'held_out' : 'dev',
    // In one order, so that a resume naming them in another is the same selection.
    products: products === null ? null : [...new Set(products)].sort(),
    markets: known.filter((m) => markets.includes(m)),
    trials: whole('trials', text('trials') as string, 1),
    capNanos: Math.floor(cap * 1e9),
    maxSearches: whole('max-searches', text('max-searches') as string, 1),
    paceMs: whole('pace-ms', text('pace-ms') as string, 0),
    samples: parseSamples(text('identity-sample'), text('price-sample')),
    keepQueryCache: on('keep-query-cache'),
    engineWait: !on('no-engine-wait'),
    webSearch: !on('no-web-search'),
    cancelAfterMs: cancel === undefined ? null : whole('cancel-after-ms', cancel, 0),
    allowDirty: on('allow-dirty'),
    allowUnknownCost: on('allow-unknown-cost'),
    heldOutAgain: on('spend-heldout-again'),
    dryRun: on('dry-run'),
  };
}

/** Why a run may not start on this commit (null: not known); null when it may. */
export function treeProblem(commit: string | null, allowDirty: boolean): string | null {
  if (allowDirty || (commit !== null && !commit.endsWith('-dirty'))) return null;
  return 'the tree has local changes, so its commit does not say what ran: commit them, or --allow-dirty';
}

/** The local note of the held-out runs started from this checkout. */
export interface HeldOutMarker {
  readonly runs: readonly { readonly id: string; readonly at: string }[];
}
export function heldOutProblem(
  marker: HeldOutMarker | null,
  runId: string,
  again: boolean,
): string | null {
  const spent = marker?.runs.map((r) => r.id) ?? [];
  if (again || spent.length === 0 || spent.includes(runId)) return null;
  return `the held-out products were already spent by ${spent.join(', ')}: go on with that run id, or --spend-heldout-again`;
}

/** Whether the harness can hold the USD cap with these prices: a call's worst case is known. */
export function enforcesCap(prices: EndpointPrices | null): boolean {
  if (prices === null || prices.currency !== 'USD') return false;
  // A prompt this long is priced by both cards, where there are two.
  return worstCaseCost(prices, 10_000_000, 1).source !== 'none';
}

export interface Planned {
  readonly key: string;
  readonly query: SearchQuery;
  readonly trial: number;
}

/**
 * The searches of the selection, a pair's trials one after the other, so what differs between them
 * is the search and not a day's price changes. A product outside the chosen split is refused by
 * name: a held-out product can never be reached through `--products`.
 */
export function plan(
  set: SearchSet,
  options: Pick<Options, 'split' | 'products' | 'markets' | 'trials'>,
): Planned[] {
  const side = set.queries.filter((q) => q.split === options.split);
  const ids = new Set(side.map((q) => q.productId));
  for (const id of options.products ?? []) {
    if (!ids.has(id)) throw new UsageError(`${id} is not a product of the ${options.split} split`);
  }
  return side
    .filter((q) => options.products === null || options.products.includes(q.productId))
    .filter((q) => options.markets.includes(q.market.country))
    .flatMap((query) =>
      Array.from({ length: options.trials }, (_, i) => ({
        key: `${query.id}#${i + 1}`,
        query,
        trial: i + 1,
      })),
    );
}

/** The most one search can spend (S§5.6 hard cap), which is also what an unknown cost counts as. */
export const WORST_SEARCH_NANOS = LIMITS.spendNanos;

/** The spend cap of one invocation: nothing starts unless its worst case still fits. */
export class SpendGuard {
  readonly cap: number;
  #spent = 0;
  constructor(capNanos: number) {
    this.cap = capNanos;
  }
  get spentNanos(): number {
    return this.#spent;
  }
  fits(worstNanos: number): boolean {
    return this.#spent + worstNanos <= this.cap;
  }
  /** Books what something cost, or its worst case when that is not known. */
  book(nanos: number | null, worstNanos: number): void {
    this.#spent += nanos ?? worstNanos;
  }
}
