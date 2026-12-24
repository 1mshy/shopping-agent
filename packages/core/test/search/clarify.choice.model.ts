// P2-F6 step 2: the intended rule as a model beside main's function, over generated inputs, before
// any change to clarify.ts. Pure: the script that runs it and writes the counts is outside the
// package. Not a test.
import { clarifyChip, type RankListing, rankResult } from '../../src/index.ts';
import { INTENT, listing, pick } from './fixtures.ts';

interface Value {
  readonly label: string;
  readonly prices: readonly number[];
  readonly ok: boolean;
}
export interface Attribute {
  readonly name: string;
  readonly nameOk: boolean;
  readonly values: readonly Value[];
}
type Verdict =
  | { readonly ask: true; readonly labels: readonly string[] }
  | { readonly ask: false; readonly why: string };
type Decision =
  | { readonly ask: true; readonly attribute: string; readonly labels: readonly string[] }
  | { readonly ask: false; readonly why: string };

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
const asksAt = ([lo, hi]: readonly [number, number]) => hi > lo && 100 * hi >= 115 * lo;

/** Spec §5.4 over the options of one attribute that a refine takes. */
function own(a: Attribute): Verdict {
  if (!a.nameOk) return { ask: false, why: 'not_refinable' };
  const usable = a.values.filter((v) => v.ok);
  if (usable.length < 2) return { ask: false, why: 'options_too_long' };
  const e = ends(usable);
  if (e === null) return { ask: false, why: 'no_open_split' };
  if (!asksAt(e)) return { ask: false, why: 'spread_under_threshold' };
  const named = usable.map((v) => ({ label: v.label, t: twice(v.prices) }));
  named.sort((x, y) => x.t - y.t || (x.label < y.label ? -1 : 1));
  const t = named.map((n) => n.t);
  if (Math.max(...t) > 4 * Math.min(...t)) return { ask: false, why: 'step_too_large' };
  return { ask: true, labels: named.map((n) => n.label) };
}

const shares = (a: Attribute, all: readonly Attribute[]) =>
  all.some((b) => b !== a && b.values.some((v) => a.values.some((w) => w.label === v.label)));

/** The attributes main compares: a split over every value that asks, no shared value; widest first. */
function ordered(all: readonly Attribute[]): Attribute[] {
  const c = all.flatMap((a) => {
    const e = ends(a.values);
    return e !== null && asksAt(e) && !shares(a, all) ? [{ a, e }] : [];
  });
  c.sort((x, y) => y.e[1] * x.e[0] - x.e[1] * y.e[0] || (x.a.name < y.a.name ? -1 : 1));
  return c.map((x) => x.a);
}

type Rule = 'main' | 'next' | 'refine_only' | 'usable_spread';
/**
 * main: the widest alone. next: down main's order, the first whose usable options ask, whatever
 * stopped the ones before. refine_only: the same, but an attribute of which the refine refuses
 * nothing ends the decision, as on main. usable_spread: the widest over usable options.
 */
function decide(all: readonly Attribute[], rule: Rule): Decision {
  const order = ordered(all);
  const first = order[0];
  if (first === undefined) return { ask: false, why: 'none' };
  const give = (a: Attribute, v: Verdict): Decision => (v.ask ? { ...v, attribute: a.name } : v);
  if (rule === 'main') return give(first, own(first));
  if (rule === 'usable_spread') {
    const reduced = all
      .filter((a) => own(a).ask && !shares(a, all))
      .map((a) => ({ ...a, values: a.values.filter((v) => v.ok) }));
    const a = ordered(reduced)[0];
    return a === undefined ? { ask: false, why: 'none' } : give(a, own(a));
  }
  for (const a of order) {
    const v = own(a);
    if (v.ask) return give(a, v);
    if (rule === 'refine_only' && a.nameOk && a.values.every((x) => x.ok)) return v;
  }
  return own(first) as Decision;
}

/** One listing per price, each stating one attribute; variants, so no price is set apart. */
function mainOf(all: readonly Attribute[]): Decision {
  const listings: RankListing[] = all.flatMap((a) =>
    a.values.flatMap((v) =>
      v.prices.map((p) =>
        listing(p, {
          options: { [a.name]: v.label },
          verdict: { relation: 'variant', decidedBy: 'rules' },
        }),
      ),
    ),
  );
  const ranked = rankResult({ intent: INTENT, listings });
  if (!ranked.ok) throw new Error(ranked.refusal.code);
  const d = clarifyChip({
    intent: INTENT,
    listings,
    result: ranked.value,
    offerable: (attribute, label) => {
      const a = all.find((x) => x.name === attribute);
      if (a === undefined || !a.nameOk) return 'intent';
      return a.values.find((v) => v.label === label)?.ok === true ? 'ok' : 'value';
    },
  });
  if (!d.ask) return { ask: false, why: d.reason };
  return { ask: true, attribute: d.chip.attribute, labels: d.chip.options.map((o) => o.label) };
}

const NAMES = ['capacity', 'size', 'memory', 'length', 'width', 'material'];
const PRICES = [100, 110, 115, 120, 150, 200, 300, 400, 500];
export function generate(rand: (n: number) => number): Attribute[] {
  const n = 1 + rand(6);
  const refuse = rand(4); // 0: nothing is refused in this input.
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

const RULES = ['next', 'refine_only', 'usable_spread'] as const;
const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
/** Smaller: fewer attributes, then values, then offers. */
const size = (all: readonly Attribute[]) =>
  all.length * 10_000 +
  all.flatMap((a) => a.values).length * 100 +
  all.flatMap((a) => a.values.flatMap((v) => v.prices)).length;

export const counts: Record<string, number> = {};
export const smallest: Record<
  string,
  { input: readonly Attribute[]; main: Decision; now: Decision }
> = {};
const add = (key: string, input?: readonly Attribute[], main?: Decision, now?: Decision) => {
  counts[key] = (counts[key] ?? 0) + 1;
  if (input === undefined || main === undefined || now === undefined) return;
  const held = smallest[key];
  if (held === undefined || size(input) < size(held.input)) smallest[key] = { input, main, now };
};

/** Counts one input: main, the model of main, and the two properties under each rule. */
export function check(input: readonly Attribute[]): void {
  const main = mainOf(input);
  const model = decide(input, 'main');
  add('inputs');
  const spreads = ordered(input).map((a) => ends(a.values) ?? ([0, 0] as const));
  if (
    spreads.some(
      (x, k) => k > 0 && x[1] * (spreads[k - 1]?.[0] ?? 0) === (spreads[k - 1]?.[1] ?? 0) * x[0],
    )
  )
    add('ties in the spread main ranks by');
  add(`attributes_${input.length}`);
  add(main.ask ? 'main_asks' : 'main_withholds');
  // The model of main is main: the same chip, or none in both.
  if (
    main.ask !== model.ask ||
    (main.ask &&
      !same(main, {
        ask: true,
        attribute: (model as { attribute: string }).attribute,
        labels: (model as { labels: readonly string[] }).labels,
      }))
  )
    add('model_differs_from_main', input, main, model);
  const nothingRefused = input.every((a) => a.nameOk && a.values.every((v) => v.ok));
  if (nothingRefused) add('nothing_refused');
  const twoPass = input.some((a) => a.nameOk && a.values.filter((v) => v.ok).length >= 2);
  const question = input.some((a) => own(a).ask && !shares(a, input));
  for (const rule of RULES) {
    const now = decide(input, rule);
    if (now.ask && !main.ask) add(`${rule}: new chips`);
    if (main.ask && !(now.ask && now.attribute === main.attribute && same(now.labels, main.labels)))
      add(`${rule}: (a) broken`, input, main, now);
    if (!now.ask && twoPass)
      add(`${rule}: (b) broken, two options pass the check`, input, main, now);
    if (!now.ask && question)
      add(`${rule}: (b) broken, usable options make a §5.4 question`, input, main, now);
    if (nothingRefused && now.ask !== main.ask)
      add(`${rule}: differs from main though nothing is refused`, input, main, now);
  }
}

/** Every two attributes of two values, two offers each: four prices, every mask of refusals. */
export function* grid(): Generator<Attribute[]> {
  const prices = [100, 115, 200, 500];
  for (let n = 0; n < 4 ** 4 * 2 ** 6; n++) {
    const price = (k: number) => prices[(n >> (2 * k)) & 3] as number;
    const bit = (k: number) => ((n >> (8 + k)) & 1) === 1;
    yield ['capacity', 'size'].map((name, i) => ({
      name,
      nameOk: bit(4 + i),
      values: [0, 1].map((k) => ({
        label: `v${i}${k}`,
        prices: [price(2 * i + k), price(2 * i + k)],
        ok: bit(2 * i + k),
      })),
    }));
  }
}
