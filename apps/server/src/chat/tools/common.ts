// What the chat's tools share (S§5.7 "Chat tools"): how a tool is built (closed schema, refusals
// instead of throws, nothing started after the run's signal), how a result shows stored rows (money
// as stored, store-written text quoted as data, S§5.15), and the size bound of a result.

import type { Tool, ToolContext, ToolOutput } from '@agentic-dasher/agent';
import { cutText, defineTool, quotedData, refusal, refusalContent } from '@agentic-dasher/agent';
import { minorUnitExponent } from '@agentic-dasher/core';
import { exportSchema } from '@agentic-dasher/llm';
import type {
  ListingCurrency,
  MinorUnitCurrency,
  Money,
  Refusal,
  WatchView,
} from '@agentic-dasher/shared';
import type { z } from 'zod';
import { iso } from '../../scheduler/time.ts';
import { WatchError } from '../../watches/service.ts';
import { amountStated } from '../amount.ts';
import type { Shown } from '../pins.ts';
import type { ChatScope, ChatServices } from '../scope.ts';

/** The most a tool result holds, in UTF-8 bytes; whole rows are left out to fit. */
export const RESULT_MAX_BYTES = 16 * 1024;
/** Store-written text is cut to this many UTF-16 units. */
const TEXT_MAX = 200;

export interface ToolDeps {
  readonly services: ChatServices;
  readonly scope: ChatScope;
  /** Send the tools strict: only for an endpoint whose `supportsStrictMode` is yes. */
  readonly strict: boolean;
}

/** Thrown inside a tool to answer the model with a refusal. */
export class ToolRefused extends Error {
  readonly refusal: Refusal;
  constructor(code: string, saw: string, hint: string) {
    super(code);
    this.name = 'ToolRefused';
    this.refusal = refusal(code, saw, hint);
  }
}

// One refusal per kind of id, with no id in it: another profile's row and no row at all answer the
// same bytes.
export const noSuchListing = () =>
  new ToolRefused(
    'not_found',
    'a listing id that no search or watch of this person holds',
    'Use a listing id from a search or watch result in this conversation, or search first.',
  );
export const noSuchWatch = () =>
  new ToolRefused(
    'not_found',
    'a watch id that is not one of this person’s watches',
    'Call list_watches and use a watch id it returns.',
  );
export const noSuchSearch = () =>
  new ToolRefused(
    'not_found',
    'a search id that is not one of this person’s searches',
    'Use the search id a search result in this conversation gave.',
  );
export const marketNotSet = () =>
  new ToolRefused(
    'market_not_set',
    'no country and currency in the settings',
    'Ask the person to set their country in Settings first.',
  );

export const noCurrencyYet = () =>
  new ToolRefused(
    'no_currency_yet',
    'a target price where no price has been read yet, so its currency is unknown',
    'Offer to go on without a target price; one can be set once a price has been read.',
  );

/** The watch service's own refusals, in its words (they hold no page text), with a fixed hint. */
function ofWatchError(error: WatchError): ToolRefused {
  if (error.code === 'not_found') return noSuchWatch();
  if (error.code === 'market_not_set') return marketNotSet();
  const hint =
    error.code === 'archived'
      ? 'Tell the person this watch was deleted; a new one can be made from a listing.'
      : 'Tell the person why it was refused and ask what they want instead.';
  return new ToolRefused(error.code, error.message, hint);
}

export interface ChatToolSpec<S extends z.ZodObject> {
  readonly name: string;
  readonly description: string;
  readonly schema: S;
  readonly sequential?: boolean;
  /** `show` notes which stored rows the result holds: those left in it, not those cut to fit. */
  execute(
    args: z.infer<S>,
    context: ToolContext,
    show: (rows: Partial<Shown>) => void,
  ): object | Promise<object>;
}

/** The refusal an error stands for, or null when it is no refusal. */
export function refusalOf(error: unknown): Refusal | null {
  if (error instanceof ToolRefused) return error.refusal;
  return error instanceof WatchError ? ofWatchError(error).refusal : null;
}

const refused = (r: Refusal): ToolOutput => ({ content: refusalContent(r), isError: true });

/** A tool of the chat. Its result object becomes JSON text; it answers every failure as a refusal. */
export function chatTool<S extends z.ZodObject>(deps: ToolDeps, spec: ChatToolSpec<S>): Tool {
  const { services, scope, strict } = deps;
  const exported = exportSchema(spec.schema, { strict, wrap: false });
  if (!exported.ok) throw new Error(`the chat tool ${spec.name}: ${exported.reason}`);
  return defineTool<z.infer<S>>({
    definition: {
      name: spec.name,
      description: spec.description,
      inputSchema: exported.sent.schema,
      strict,
    },
    schema: spec.schema as unknown as z.ZodType<z.infer<S>>,
    sequential: spec.sequential ?? false,
    execute: async (args, context) => {
      const signal = AbortSignal.any([scope.signal, context.signal]);
      try {
        if (signal.aborted) {
          throw new ToolRefused(
            'stopped',
            'a run that was stopped before this call started',
            'Nothing was done. Do not call another tool.',
          );
        }
        let shown: Shown = { rows: [], watched: [], headlines: [] };
        const result = await spec.execute(args, { ...context, signal }, (rows) => {
          shown = { ...shown, ...rows };
        });
        const content = JSON.stringify(result);
        scope.shown.push({ ...shown, content });
        return content;
      } catch (error) {
        const known = refusalOf(error);
        if (known !== null) return refused(known);
        // Its message may hold a stored URL or a database's words: for the log, not the model.
        services.onError?.(error, `chat tool ${spec.name}`);
        const hint = 'Tell the person this did not work and that they can try again.';
        return refused(refusal('tool_failed', `an internal error in ${spec.name}`, hint));
      }
    },
  });
}

/** Text a store or a person wrote, as quoted data (S§5.15); null stays null. */
export function quotedText(name: string, text: string | null): string | null {
  return text === null ? null : quotedData(name, cutText(text, TEXT_MAX));
}

export interface PriceShown {
  readonly amount_minor: number | null;
  readonly currency: ListingCurrency;
}

/** A stored price as it is; with none, the explicit unknown (S§2.2). */
export function shownPrice(price: Money | null): PriceShown {
  return price === null
    ? { amount_minor: null, currency: 'unknown' }
    : { amount_minor: price.amountMinor, currency: price.currency };
}

export const asOf = (scope: ChatScope): string => iso(scope.now());

/**
 * The result `render` makes of the lists, with whole rows taken off the end of the last list that
 * has any until it fits RESULT_MAX_BYTES. `render` counts what is left out from what it is given.
 */
export function fitted<T>(
  lists: readonly (readonly T[])[],
  render: (kept: readonly (readonly T[])[]) => object,
): object {
  const kept = lists.map((list) => [...list]);
  for (;;) {
    const result = render(kept);
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= RESULT_MAX_BYTES) return result;
    const last = kept.findLast((list) => list.length > 0);
    if (last === undefined) throw new Error('a tool result with no rows is over the size bound');
    last.pop();
  }
}

/**
 * The target price a model asked for: an amount the person wrote, in a currency code read from the
 * stored listing or watch (the ruling in S§5.7 "Chat tools").
 */
export function statedTarget(
  scope: ChatScope,
  amountMinor: number,
  currency: MinorUnitCurrency | null,
): Money {
  if (currency === null) throw noCurrencyYet();
  const exponent = minorUnitExponent(currency);
  if (!exponent.ok || !amountStated(amountMinor, exponent.value, scope.userMessages)) {
    throw new ToolRefused(
      'amount_not_stated',
      `a target price in ${currency} that matches no number the person wrote`,
      'Ask the person to write the amount in digits, then pass that amount in minor units.',
    );
  }
  return { amountMinor, currency };
}

/** A watch as every watch tool shows it: what is stored, nothing worked out. */
export function shownWatch(w: WatchView) {
  return {
    watch_id: w.id,
    status: w.status,
    // A link watch's input is an address: its listing's title and store name it instead.
    name: w.kind === 'query' ? quotedText('watch_name', w.input) : null,
    currency: w.currency ?? 'unknown',
    target_price: w.rules.targetPrice === null ? null : shownPrice(w.rules.targetPrice),
    target_in_other_currency: w.targetCurrencyMismatch,
    drop_basis_points: w.rules.dropBasisPoints,
    restock_alert: w.rules.restock,
    reference:
      w.reference === null
        ? null
        : { price: shownPrice(w.reference.price), kind: w.reference.kind },
    lookup: w.lookup === null ? null : { state: w.lookup.state, error: w.lookup.error },
    tracked_listings: w.counts.tracked,
  };
}
