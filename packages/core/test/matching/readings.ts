// The properties of the two readings (S§5.4, P2-M1), as one check of one pair against the frozen
// matchers before the readings (main/) and before P2-V4 (main-t12.5/), and the generated pairs they are
// run over. evals/gold/test/readings.test.ts runs
// the same check over the gold set's dev rows, the corpus and the live titles.
import { decideMatch } from '../../src/matching/match.ts';
import type { MatchAsked, MatchDecision, MatchInput } from '../../src/matching/types.ts';
import { decideMatch as mainDecides } from './main/match.ts';
import { decideMatch as t125Decides } from './main-t12.5/match.ts';

const RESTRICTING = ['code_shorter', 'loosely_named'];
const same = (a: MatchDecision, b: MatchDecision) => JSON.stringify(a) === JSON.stringify(b);

export interface Checked {
  /** What the pair breaks, by name. P4 is P1 and P3 over pairs with identifiers. */
  readonly broken: readonly string[];
  readonly main: MatchDecision;
  /** The verdict of every caller but the search. */
  readonly plain: MatchDecision;
  /** The verdict of the search. */
  readonly search: MatchDecision;
  readonly takenBack: boolean;
  readonly opened: boolean;
}

export function checkReadings(input: MatchInput): Checked {
  const main = mainDecides(input);
  const plain = decideMatch(input);
  const search = decideMatch(input, { openRejections: true });
  const broken: string[] = [];
  // P1: exact only where main says exact, whoever asks.
  if (main.relation !== 'exact' && [plain, search].some((d) => d.relation === 'exact')) {
    broken.push('P1');
  }
  // P2: without the option, main's answer to the letter, but for an exact taken back.
  const takenBack =
    main.relation === 'exact' && plain.relation === 'unknown' && RESTRICTING.includes(plain.rule);
  if (!same(plain, main) && !takenBack) broken.push('P2');
  // P3: with it, the same, but for a rejection, or a Combo (P2-V4), opened under its own name.
  const opened =
    (['other_model', 'other_line'].includes(plain.relation) || plain.rule === 'combo') &&
    search.relation === 'unknown' &&
    search.rule === 'lenient_only' &&
    search.decidedBy === 'rules' &&
    search.differingAttrs.length === 0;
  if (!same(search, plain) && !opened) broken.push('P3');
  // P5: what the matcher before P2-V4 took back stays taken back. P1 cannot see it, as the matcher
  // before the readings said exact there: code calls exact, for whoever asks, only what t12.5 did.
  const before = t125Decides(input);
  if (before.relation !== 'exact' && [plain, search].some((d) => d.relation === 'exact')) {
    broken.push('P5');
  }
  return { broken, main, plain, search, takenBack, opened };
}

export interface Pair {
  readonly family: string;
  readonly input: MatchInput;
}

const asked = (name: string, brand: string, model: string, more: Partial<MatchAsked> = {}) => ({
  name,
  brand,
  model,
  mpn: null,
  gtin: null,
  mustHave: [],
  packQuantity: null,
  ...more,
});

const pair = (family: string, ask: MatchAsked, title: string, brand: string | null): Pair => ({
  family,
  input: { asked: ask, listing: { title, brand, mpn: null, gtin: null, variant: {}, url: null } },
});

/** Drives of one maker, whose codes share a stem, under every order a store writes a title in. */
function* drives(): Generator<Pair> {
  const codes = ['SN850X', 'SN850', 'SN850P', 'SN770'];
  const extras = ['', 'M.2 SSD', 'NVMe SSD Gen 4', 'SSD WDS200T2X0E', 'WDS100T2X0E', '4.0 M.2'];
  for (const a of codes) {
    const names = [
      `WD_BLACK ${a} 2 TB`,
      `WD_BLACK ${a} 2 TB NVMe SSD`,
      `Western Digital ${a} 2TB`,
      `WD ${a} M.2 SSD`,
    ];
    for (const l of codes) {
      for (const maker of ['WD_BLACK', 'Western Digital', '']) {
        for (const extra of extras) {
          for (const words of [
            [maker, l, '2TB', extra],
            [maker, l, extra, '2TB'],
            [maker, extra, l, '2TB'],
            [extra, '2TB', l, maker],
          ]) {
            const title = words.filter((w) => w !== '').join(' ');
            for (const name of names) {
              for (const field of [null, 'WD', 'Western Digital', 'Western Digital (WD)']) {
                yield pair('drives', asked(name, 'Western Digital', a), title, field);
              }
            }
          }
        }
      }
    }
  }
}

/** Lines and products of a brand with a short name that have no model code at all. */
function* lines(): Generator<Pair> {
  const names = ['Red', 'Blue', 'Red Plus', 'My Passport', 'P40'];
  for (const a of names) {
    for (const l of [...names, '-40 Multi-Use Product']) {
      for (const maker of ['WD', 'Western Digital']) {
        for (const field of [null, 'WD', 'Western Digital', 'WD_BLACK', 'Red']) {
          for (const size of ['4TB', '8oz']) {
            const title = `${maker}${l.startsWith('-') ? '' : ' '}${l} ${size}`;
            yield pair(
              'lines',
              asked(`Western Digital ${a} 4TB`, 'Western Digital', a),
              title,
              field,
            );
          }
        }
      }
    }
  }
}

/** A specification is the only long code of the asked name; the model is a word and a number. */
function* specifications(): Generator<Pair> {
  for (const [brand, model, spec, kind] of [
    ['Acme', 'Wave', 'IP67', 'Speaker'],
    ['Nexo', 'Mesh', 'WiFi6E', 'Router'],
    ['Zentro', 'Fury', 'DDR5', 'Memory'],
    ['Acme', 'Vista', 'HDR10', 'Monitor'],
    ['Nexo', 'Dock', 'USB3', 'Hub'],
  ] as const) {
    for (const other of ['', '3', '5', 'S2', 'Q550', '970']) {
      for (const field of [null, brand]) {
        for (const name of [`${brand} ${model} ${spec}`, `${brand} ${model} ${kind} ${spec}`]) {
          for (const tail of [`${spec} ${kind}`, `${kind}, ${spec}`, `${kind} KJB220 ${spec}`]) {
            const title = `${brand} ${model} ${other} ${tail}`.replace(/\s+/g, ' ');
            yield pair('specifications', asked(name, brand, model), title, field);
          }
        }
      }
    }
  }
}

/** The asked code stated in full beside something else: a second product, a part, another size. */
function* besideTheCode(): Generator<Pair> {
  const beside = [
    'KJB2200',
    'KJB220 Drip Tray',
    'SP0001473 Replacement Lid',
    'and Acme QT2200 Toaster',
    'and QT-2200',
    '+ QT2200',
    '/ QT2200',
    ', QT2200 Toaster',
    'with QT2200 Toaster',
    'ZY9900',
    'V2',
    '3',
    'Stand',
    'M.2',
    '(KJB2200)',
  ];
  for (const [brand, model, kind] of [
    ['Acme', 'ZX4400', 'Blender'],
    ['Nexo', 'WH-2000XR5', 'Headphones'],
    ['Zentro', 'BES870XL', 'Espresso Machine'],
  ] as const) {
    for (const name of [
      `${brand} ${model}`,
      `${brand} ${model} ${kind}`,
      `${brand} ${kind} ${model}`,
    ]) {
      for (const b of beside) {
        for (const field of [null, brand, kind, 'Generic']) {
          for (const title of [
            `${brand} ${model} ${b}`,
            `${brand} ${model} ${kind} ${b}`,
            `${brand} ${b} ${model}`,
            `${kind} ${b} ${brand} ${model}`,
          ]) {
            yield pair('beside the code', asked(name, brand, model), title, field);
          }
        }
      }
    }
  }
}

/** Two drives of one name that differ in their form factor alone. */
function* formFactors(): Generator<Pair> {
  const forms = ['', 'M.2', 'M.2 2280', '2.5" SATA', '2.5-inch'];
  for (const [brand, model] of [
    ['Acme', 'MX500'],
    ['Nexo', 'A400'],
    ['Western Digital', 'SA510'],
  ] as const) {
    for (const a of forms) {
      for (const l of forms) {
        for (const field of [null, brand, 'WD']) {
          for (const title of [
            `${brand} ${model} ${l} 1TB SSD`,
            `${l} SSD ${brand} ${model} 1TB`,
          ]) {
            const name = `${brand} ${model} 1TB ${a} SSD`.replace(/\s+/g, ' ');
            yield pair('form factors', asked(name, brand, model), title.trim(), field);
          }
        }
      }
    }
  }
}

/** The brand field is a word of the asked brand or name, and the maker of another product. */
function* askedWordFields(): Generator<Pair> {
  for (const [name, brand, model, title, field] of [
    ['Acme Nexo GraFo RTX 4070', 'Acme', 'GraFo RTX 4070', 'Nexo GraFo RTX 4070', 'Nexo'],
    ['Zentro Nexo Phone 8 Case', 'Zentro', 'Nexo Phone 8 Case', 'Nexo Phone 8 Case', 'Nexo'],
    ['Golden Acme Mixer', 'Golden Acme', 'Mixer', 'Acme Mixer', 'Acme'],
    ['Philips Sonicare 4100', 'Philips Sonicare', '4100', 'Philips Series 4100 Shaver', 'Philips'],
    ['Philips Sonicare 4100', 'Philips Sonicare', '4100', 'Philips Sonicare 4100', 'PHILIPS'],
    ['Acme Strato Black 700', 'Acme', 'Strato 700', 'Strato 700 Black', 'Strato'],
  ] as const) {
    for (const tail of ['', ' 12GB', ' Black', ', New']) {
      for (const f of [field, field.toUpperCase(), brand, null, 'Generic']) {
        yield pair('fields of asked words', asked(name, brand, model), title + tail, f);
      }
    }
  }
}

/**
 * The asked code written apart, and titles that write it together, alone or beside a shorter one
 * (P2-V4). Not among `generatedPairs`, over which the search's judge is compared with the matcher
 * before P2-V4: a search opens some of these.
 */
export function* joinedCodes(): Generator<Pair> {
  for (const [brand, word, code, short, kind] of [
    ['Acme', 'DCX', '791D2', '791', 'Drill'],
    ['Nexo', 'BEX', '870XL', '870', 'Espresso Machine'],
    ['Zentro', 'WH', '1000XM5', '1000', 'Headphones'],
  ] as const) {
    const joined = `${word}${code}`;
    for (const s of [`${word}-${short}`, `${word} ${short}`, `${word}${short}`]) {
      for (const title of [
        `${brand} ${joined}`,
        `${brand} ${joined} ${kind}`,
        `${kind} ${brand}, ${s} (body of the ${joined})`,
        `${kind} ${brand}, ${s}, ${joined}`,
        `${brand} ${s} and ${joined}`,
        `${s} ${brand} ${kind} for ${joined}`,
      ]) {
        for (const name of [`${brand} ${word} ${code}`, `${brand} ${word} ${code} ${kind}`]) {
          for (const field of [null, brand, `${brand} Pro`, `${brand} Tools`]) {
            yield pair('joined codes', asked(name, brand, `${word} ${code}`), title, field);
          }
        }
      }
    }
  }
}

const GTIN = '04006381333931';
const OTHER_GTIN = '012345678905';

/** Every third pair again with identifiers: equal, different, and one side silent. */
function* identified(pairs: Iterable<Pair>): Generator<Pair> {
  let i = 0;
  for (const p of pairs) {
    if (i++ % 3 !== 0) continue;
    const { asked: a, listing: l } = p.input;
    const mpn = 'QQ-7710-A';
    for (const [aIds, lIds] of [
      [{ mpn }, { mpn }],
      [{ gtin: GTIN }, { gtin: GTIN }],
      [
        { mpn, gtin: GTIN },
        { mpn: 'QQ-7710-B', gtin: GTIN },
      ],
      [
        { mpn, gtin: GTIN },
        { mpn, gtin: OTHER_GTIN },
      ],
      [{ mpn }, { mpn: 'RR-9920-C' }],
      [{}, { mpn: a.model }],
    ] as const) {
      yield {
        family: 'identifiers',
        input: { asked: { ...a, ...aIds }, listing: { ...l, ...lIds } },
      };
    }
  }
}

function* named(): Generator<Pair> {
  yield* lines();
  yield* specifications();
  yield* besideTheCode();
  yield* formFactors();
  yield* askedWordFields();
}

/** Every generated pair once: full enumerations, no random numbers. */
export function generatedPairs(): readonly Pair[] {
  const seen = new Map<string, Pair>();
  for (const from of [drives(), named(), identified(named()), identified(drives())]) {
    for (const p of from) seen.set(JSON.stringify(p.input), p);
  }
  return [...seen.values()];
}
