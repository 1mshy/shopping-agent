// P2-F6: a model of which attribute the chip asks about, for the generated tests. It holds two
// rules: main's before P2-F6 (the attribute with the widest split, alone) and the one built (an
// attribute that is not asked is passed over for the next, unless a step over 4 times ended it).
// Written apart from clarify.ts, over plain numbers. Pure.
import {
  type ClarifyDecision,
  type ClarifyInput,
  clarifyChip,
  type RankListing,
  rankResult,
} from '../../src/index.ts';
import { INTENT, listing, pick } from './fixtures.ts';

export interface Attribute {
  readonly name: string;
  /** False: a refine refuses the attribute whatever the value (`intent`). */
  readonly nameOk: boolean;
  /** Each value's offers by price; `ok` false: a refine refuses the value. */
  readonly values: readonly {
    readonly label: string;
    readonly prices: readonly number[];
    readonly ok: boolean;
  }[];
}
type Value = Attribute['values'][number];
export type Decision =
  | {
      readonly ask: true;
      readonly attribute: string;
      readonly labels: readonly string[];
      readonly spreadBp: number | null;
    }
  | { readonly ask: false; readonly reason: string };

const no = (reason: string): Decision => ({ ask: false, reason });

const twice = (prices: readonly number[]): number => {
  const s = [...prices].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? 2 * (s[m] as number) : (s[m - 1] as number) + (s[m] as number);
};
/** Lowest and highest median among the values of two offers or more; null with no split. */
function ends(values: readonly Value[]): readonly [number, number] | null {
  const m = values.filter((v) => v.prices.length >= 2).map((v) => twice(v.prices));
  return m.length < 2 ? null : [Math.min(...m), Math.max(...m)];
}
const wide = ([lo, hi]: readonly [number, number]) => hi > lo && 100 * hi >= 115 * lo;

/** What is decided about one attribute once it is the chosen one. */
export function own(a: Attribute): Decision {
  if (!a.nameOk) return no('not_refinable');
  const usable = a.values.filter((v) => v.ok);
  if (usable.length < 2) return no('options_too_long');
  const e = ends(usable);
  if (e === null) return no('no_open_split');
  if (!wide(e)) return no('spread_under_threshold');
  const named = usable.map((v) => ({ label: v.label, t: twice(v.prices) }));
  named.sort((x, y) => x.t - y.t || (x.label < y.label ? -1 : 1));
  const t = named.map((n) => n.t);
  if (Math.max(...t) > 4 * Math.min(...t)) return no('step_too_large');
  return {
    ask: true,
    attribute: a.name,
    labels: named.map((n) => n.label),
    spreadBp: Math.floor((10_000 * (e[1] - e[0])) / e[0]),
  };
}

const shares = (a: Attribute, all: readonly Attribute[]) =>
  all.some((b) => b !== a && b.values.some((v) => a.values.some((w) => w.label === v.label)));

/** The attributes that are compared: a wide split over every value, no shared value; widest first. */
export function ordered(all: readonly Attribute[]): Attribute[] {
  const c = all.flatMap((a) => {
    const e = ends(a.values);
    return e !== null && wide(e) && !shares(a, all) ? [{ a, e }] : [];
  });
  c.sort((x, y) => y.e[1] * x.e[0] - x.e[1] * y.e[0] || (x.a.name < y.a.name ? -1 : 1));
  return c.map((x) => x.a);
}

/** `widest`: main before P2-F6. `passed_over`: the rule built. */
export function decide(all: readonly Attribute[], rule: 'widest' | 'passed_over'): Decision {
  const order = ordered(all);
  const first = order[0];
  if (first === undefined) {
    const splits = all.map((a) => ends(a.values)).filter((e) => e !== null);
    if (splits.some(wide)) return no('attribute_names_differ');
    return no(splits.length > 0 ? 'spread_under_threshold' : 'no_open_split');
  }
  if (rule === 'widest') return own(first);
  for (const a of order) {
    const d = own(a);
    if (d.ask) return d;
    if (d.reason === 'step_too_large') break;
  }
  return own(first);
}

/** These attributes as listings, one per price, each stating one; variants, so none is an outlier. */
export function listingsOf(all: readonly Attribute[]): RankListing[] {
  return all.flatMap((a) =>
    a.values.flatMap((v) =>
      v.prices.map((p) =>
        listing(p, {
          options: { [a.name]: v.label },
          verdict: { relation: 'variant', decidedBy: 'rules' },
        }),
      ),
    ),
  );
}

/** What `ask` decides about them, with a check that refuses what the input says. */
export function decided(
  all: readonly Attribute[],
  ask: (input: ClarifyInput) => ClarifyDecision = clarifyChip,
): Decision {
  const listings = listingsOf(all);
  const ranked = rankResult({ intent: INTENT, listings });
  if (!ranked.ok) throw new Error(ranked.refusal.code);
  const d = ask({
    intent: INTENT,
    listings,
    result: ranked.value,
    offerable: (attribute, label) => {
      const a = all.find((x) => x.name === attribute);
      if (a === undefined || !a.nameOk) return 'intent';
      return a.values.find((v) => v.label === label)?.ok === true ? 'ok' : 'value';
    },
  });
  if (!d.ask) return no(d.reason);
  const { attribute, options, spreadBp } = d.chip;
  return { ask: true, attribute, labels: options.map((o) => o.label), spreadBp };
}

const NAMES = ['capacity', 'size', 'memory', 'length', 'width', 'material'];
const PRICES = [100, 110, 115, 120, 150, 200, 300, 400, 500];

/** One to six attributes of one to four values; in one input of four nothing is refused. */
export function generate(rand: (n: number) => number): Attribute[] {
  const n = 1 + rand(6);
  const refuse = rand(4);
  return NAMES.slice(0, n).map((name, i) => ({
    name,
    nameOk: refuse === 0 || rand(6) !== 0,
    values: Array.from({ length: 1 + rand(4) }, (_, k) => {
      const p = pick(rand, PRICES);
      return {
        label: rand(40) === 0 ? 'shared' : `v${i}${k}`,
        prices: Array.from({ length: 1 + rand(3) }, () => p),
        ok: refuse === 0 || rand(3) !== 0,
      };
    }).filter((v, k, vs) => vs.findIndex((w) => w.label === v.label) === k),
  }));
}
