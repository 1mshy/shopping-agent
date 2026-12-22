// The asked side as the search's planner writes it, for the matcher scorer. A gold product carries
// the MPN and GTIN a store published; the planner has no field for either (S§5.4), so a search
// without a barcode asks with neither. Scoring only the gold identity therefore measures tier 1
// doing work it cannot do in a search. The planner also writes the name "as a shop would title
// it", often with the kind of thing at the end ("... NVMe SSD"), which a gold name never has.
//
// Dev split only: the words below name no held-out product, and the scorer refuses this mode there.
import type { MatchAsked, MatchOptions } from '@agentic-dasher/core';
import type { SplitSide } from './formats.ts';

/**
 * What a shop's title would call each dev product of set matcher-v1, one phrase per product in the
 * language of its market. Written by hand by the unit's builder (a Claude agent, P2-M1, 2026-12-22),
 * from the product and not from its listings; no planner wrote them.
 */
export const CATEGORY_WORDS: Readonly<Record<string, string>> = {
  'a1-mini': '3D Printer',
  'airpods-pro-2': 'Earbuds',
  'anker-737': 'Portable Charger',
  'anker-prime-power-bank-de': 'Power Bank',
  'bosch-gsr-18v-65-de': 'Akku-Bohrschrauber',
  'braun-series-9-ca': 'Electric Shaver',
  'breville-barista-express-ca': 'Espresso Machine',
  'brita-10-cup': 'Water Pitcher',
  'centauri-carbon-2-us': '3D Printer',
  'cosori-turboblaze-6qt': 'Air Fryer',
  dcd793d1: 'Cordless Drill',
  dcf850: 'Impact Driver',
  'dewalt-dcd791-de': 'Akku-Bohrschrauber',
  'dreame-pocket-neo-2-de': 'Haartrockner',
  'hd-600-us': 'Headphones',
  'instant-pot-duo': 'Pressure Cooker',
  'instant-pot-duo-plus-6qt': 'Pressure Cooker',
  k1c: '3D Printer',
  'keurig-k-mini': 'Coffee Maker',
  'kobra-3-max-v2-combo-de': '3D-Drucker',
  'kobra-x-combo-us': '3D Printer',
  'laifen-neo-de': 'Haartrockner',
  'laifen-swift-us': 'Hair Dryer',
  'milwaukee-2953-20': 'Impact Driver',
  'mx-master-3s': 'Wireless Mouse',
  'mx-master-3s-de': 'Maus',
  'oneblade-ca': 'Trimmer',
  'p1s-combo': '3D Printer',
  'polylite-pla-us': 'Filament',
  'remington-f5-us': 'Electric Shaver',
  'satechi-hub-us': 'USB-C Hub',
  'saturn-4-ultra': 'Resin 3D Printer',
  'saturn-4-ultra-16k-de': 'Resin 3D-Drucker',
  'sn850x-2tb': 'NVMe SSD',
  'sonicare-4100': 'Electric Toothbrush',
  'space-2-us': 'Headphones',
  'space-one-de': 'Kopfhörer',
  'ugreen-nexode-65w-us': 'USB-C Charger',
  'wh-1000xm5': 'Headphones',
  'wh-1000xm5-us': 'Headphones',
  'wmf-lono-kettle-de': 'Wasserkocher',
};

/** The asked side without the identifiers the planner cannot write. */
export function plannerShaped(asked: MatchAsked): MatchAsked {
  return { ...asked, mpn: null, gtin: null };
}

/** The same, with the product's category words behind the name unless the name holds them already. */
export function withCategoryWords(
  asked: MatchAsked,
  productId: string,
  words: Readonly<Record<string, string>> = CATEGORY_WORDS,
): MatchAsked {
  const phrase = words[productId];
  if (phrase === undefined) throw new Error(`no category words for product ${productId}`);
  if (asked.name.toLowerCase().includes(phrase.toLowerCase())) return asked;
  return { ...asked, name: `${asked.name} ${phrase}` };
}

export interface MatcherReport {
  /** Added to the report's heading. */
  readonly note: string;
  readonly ask: (asked: MatchAsked, productId: string) => MatchAsked;
  readonly options: MatchOptions;
}

/**
 * The reports the scorer prints: the gold identity as a watch asks for it, then, when asked for,
 * the planner-shaped ones as the search does, with its option.
 */
export function reportsFor(flags: {
  readonly plannerShaped: boolean;
  readonly categoryWords: boolean;
}): readonly MatcherReport[] {
  const search = { openRejections: true };
  const planner = flags.plannerShaped || flags.categoryWords;
  const reports: MatcherReport[] = [
    { note: planner ? ', asked with the gold MPN and GTIN' : '', ask: (a) => a, options: {} },
  ];
  if (planner) {
    reports.push({
      note: ', planner-shaped: no MPN, no GTIN',
      ask: plannerShaped,
      options: search,
    });
  }
  if (flags.categoryWords) {
    reports.push({
      note: ', planner-shaped with category words behind the name',
      ask: (a, id) => withCategoryWords(plannerShaped(a), id),
      options: search,
    });
  }
  return reports;
}

/** Why this mode may not run on a side, or null when it may. */
export function plannerShapedRefusal(side: SplitSide): string | null {
  return side === 'dev'
    ? null
    : 'the planner-shaped figures are for the dev split only: the held-out side is run once, at the phase gate, on the gold identity';
}
