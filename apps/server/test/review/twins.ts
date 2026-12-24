// Pairs of review files that differ in nothing but what the engine decided, and a walk of answers over
// both, for the blind property at the store (blind.test.ts) and over HTTP (blind-http.test.ts).
//
// What differs between the twins is all the format says of the engine's decision: `shown`,
// `inIdentitySample`, the order of the listings, whether a listing has a price question (one
// without is there because it was called exact) and what the headline is, if there is one. The last
// two are shown in the end, so the walk leaves open, in every pair where they differ, an answer that
// they wait for. The twins of every second seed are of format version 6: which prices were drawn for
// the price sample differs, and what each was read from does too, since no answer says either.
import {
  asVersion6,
  best,
  cad,
  listing,
  offer,
  pair,
  type Random,
  reviewFile,
  type SyntheticFile,
  save,
  seeded,
  shown,
} from './synthetic.ts';

const RELATIONS = ['exact', 'variant', 'other_model', 'unknown', null];
const VERDICTS = ['yes', 'no', 'unclear', null];
const NOTES = ['a note', 'another', null];

type Ask = { question: string; id: string; values: readonly unknown[] };

/** Two files, and the questions a walk must leave open. */
function twins(random: Random, version: 5 | 6) {
  const products = Array.from({ length: 1 + random.int(4) }, (_, p) =>
    pair(
      `p${p}`,
      Array.from({ length: random.int(6) }, (_, l) =>
        listing(
          `p${p}-l${l}`,
          Array.from({ length: random.int(3) }, (_, o) => offer(`p${p}-l${l}-o${o}`, 10_000 + o)),
        ),
      ),
    ),
  );
  const one = reviewFile(products);
  const two = structuredClone(one);
  const open = new Set<string>();
  for (const [i, p] of one.products.entries()) {
    const other = two.products[i] as (typeof two.products)[number];
    if (random.chance(0.6)) {
      // Something shown later differs: which listings have a price question, and the headline.
      const keep = random.pick([`best ${p.id}`, ...p.listings.map((l) => `relation ${l.id}`)]);
      open.add(keep);
      for (const [j, l] of p.listings.entries()) {
        if (`relation ${l.id}` !== keep && random.chance(0.6)) continue;
        open.add(`relation ${l.id}`);
        const twin = other.listings[j] as (typeof other.listings)[number];
        const side = random.pick([l, twin]);
        side.offers = side.offers.length > 0 ? [] : [offer(`${l.id}-new`, 12_345)];
      }
      const heads = [null, { store: 'b.example', url: 'https://b.example/', price: cad(5) }];
      if (random.chance(0.7)) random.pick([p, other]).headline = random.pick(heads);
    } else if (random.chance(0.3)) {
      p.headline = null;
      other.headline = null;
    }
    for (const side of [p, other]) {
      for (const l of side.listings) {
        const exact = random.chance(0.5);
        l.shown = shown(exact);
        l.inIdentitySample = exact;
      }
      const first = (l: { inIdentitySample: boolean }) => (l.inIdentitySample ? 0 : 1);
      side.listings = random.shuffle(side.listings).sort((a, b) => first(a) - first(b));
    }
  }
  if (version === 6) {
    for (const [side, name] of [one, two].map((file, i) => [file, `twin${i}`] as const)) {
      asVersion6(
        side,
        () => random.chance(0.5),
        (id) => `${name} ${id}`,
      );
    }
  }
  return { one, two, open };
}

const asksOf = (file: SyntheticFile): Ask[] =>
  file.products.flatMap((p) => [
    { question: 'best', id: p.id, values: [best(), best('80.00'), { found: false }, null] },
    { question: 'headline', id: p.id, values: VERDICTS },
    { question: 'pair_note', id: p.id, values: NOTES },
    ...p.listings.flatMap((l) => [
      { question: 'relation', id: l.id, values: RELATIONS },
      { question: 'listing_note', id: l.id, values: NOTES },
      ...l.offers.map((o) => ({ question: 'price', id: o.id, values: VERDICTS })),
    ]),
  ]);

/** The twins of a seed and the next save of their walk; null when every question is left open. */
export function walkOf(seed: number) {
  const random = seeded(seed);
  const { one, two, open } = twins(random, seed % 2 === 0 ? 5 : 6);
  const known = [...asksOf(one), ...asksOf(two)].map((x): [string, Ask] => [
    `${x.question} ${x.id}`,
    x,
  ]);
  const allowed = [...new Map(known)].filter(([key]) => !open.has(key)).map(([, ask]) => ask);
  /** What was taken so far, by question. */
  const held = new Map<string, unknown>();
  const next = () => {
    if (allowed.length === 0) return null;
    const { question, id, values } = random.pick(allowed);
    // Mostly an answer, so that a walk gets to what is shown last.
    const value = random.chance(0.8) ? values[0] : random.pick(values);
    const key = `${question} ${id}`;
    const was = random.chance(0.9) ? (held.get(key) ?? null) : random.pick(values);
    return { key, body: save(question, id, value, was), taken: () => held.set(key, value) };
  };
  return { one, two, differs: open.size > 0, held, next };
}
