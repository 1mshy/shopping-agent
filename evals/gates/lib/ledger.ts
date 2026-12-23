// The live drills' money. One file a run id, `spend.jsonl`: a line is written before a request
// leaves, holding the most it can cost, and a second when its whole reply was read, holding what it
// did cost. A request with no second line (cut, failed, or the process died) stays booked at its
// most. So whatever is not recorded is counted, and the cap holds over every invocation of the id.
//
// The arithmetic is the drill's own, on a card written here, and takes nothing from packages/llm:
// it is also what the recorded costs are compared with (adapter-checks.ts).
import { existsSync, readFileSync } from 'node:fs';
import { appendChecked } from '../../search/lib/secret.ts';

/** Over all invocations of a run id (the orchestrator's ruling, 2026-12-22). No flag raises it. */
export const CAP_NANOS = 500_000_000;

/** Claude Haiku 5.5's price for prompts up to 100,000 tokens, in nano-dollars a token. */
export const CARD = {
  model: 'claude-haiku-5-5',
  input: 100,
  output: 500,
  cacheRead: 10,
  /** The five-minute cache, which is the one the adapter asks for. */
  cacheWrite: 125,
  upToPromptTokens: 100_000,
} as const;

/** The usage as the wire states it: `input_tokens` leaves the cached tokens out. */
export interface WireUsage {
  readonly input: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
  /** Thinking included. */
  readonly output: number;
  readonly thinking: number | null;
}

/** What a reply costs by hand; null where the card does not say (a longer prompt). */
export function handCost(u: WireUsage): number | null {
  if (u.input + u.cacheWrite + u.cacheRead > CARD.upToPromptTokens) return null;
  return (
    u.input * CARD.input +
    u.cacheWrite * CARD.cacheWrite +
    u.cacheRead * CARD.cacheRead +
    u.output * CARD.output
  );
}

/** For what a provider adds to a request that is not in its body (the tools' own prompt). */
const ADDED_TOKENS = 1_000;
/** The most a request can cost: a token for every byte, at the dearest input price. */
export function worstCost(body: string): number {
  const cap = (JSON.parse(body) as { max_tokens?: unknown }).max_tokens;
  if (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap < 1) {
    throw new Error('a model request has no max_tokens, so its cost has no bound');
  }
  return (Buffer.byteLength(body) + ADDED_TOKENS) * CARD.cacheWrite + cap * CARD.output;
}

export class CapReached extends Error {
  override name = 'CapReached';
}

type Line =
  | { readonly t: 'reserve'; readonly id: number; readonly unit: string; readonly nanos: number }
  | { readonly t: 'settle'; readonly id: number; readonly nanos: number };

export interface Ledger {
  spentNanos(): number;
  leftNanos(): number;
  /** Writes the request's line and gives its id. Throws CapReached, nothing written, over the cap. */
  reserve(nanos: number, unit: string): number;
  settle(id: number, nanos: number): void;
  /** Whether a request was refused for the cap since the ledger was opened. */
  refused(): boolean;
}

export function openLedger(file: string, key: string | null, capNanos: number = CAP_NANOS): Ledger {
  const booked = new Map<number, number>();
  const take = (line: Line) => {
    const nanos = line.nanos;
    if (!Number.isSafeInteger(nanos) || nanos < 0 || !Number.isSafeInteger(line.id)) {
      throw new Error('not an amount');
    }
    if (line.t === 'settle' && !booked.has(line.id)) throw new Error('settles nothing');
    booked.set(line.id, nanos);
  };
  if (existsSync(file)) {
    const text = readFileSync(file, 'utf8');
    for (const [i, line] of text.split('\n').entries()) {
      if (line === '') continue;
      try {
        take(JSON.parse(line) as Line);
      } catch {
        // Closed, not open: money that cannot be read may have been spent.
        throw new Error(
          `${file}: line ${i + 1} cannot be read: start another run id (its cap is a new one)`,
        );
      }
    }
    if (text !== '' && !text.endsWith('\n')) {
      throw new Error(`${file} ends in half a line: start another run id (its cap is a new one)`);
    }
  }
  let refused = false;
  const write = (line: Line & { readonly at?: string }) => {
    appendChecked(file, `${JSON.stringify({ ...line, at: new Date().toISOString() })}\n`, key);
    take(line);
  };
  const spentNanos = () => [...booked.values()].reduce((sum, n) => sum + n, 0);
  return {
    spentNanos,
    leftNanos: () => capNanos - spentNanos(),
    reserve(nanos, unit) {
      if (!Number.isSafeInteger(nanos) || nanos <= 0) throw new Error('a request has a cost');
      if (spentNanos() + nanos > capNanos) {
        refused = true;
        throw new CapReached(`the cap of ${capNanos} nano-dollars does not cover another request`);
      }
      const id = Math.max(0, ...booked.keys()) + 1;
      write({ t: 'reserve', id, unit, nanos });
      return id;
    },
    settle: (id, nanos) => write({ t: 'settle', id, nanos }),
    refused: () => refused,
  };
}
