// Three forms the strict rules refuse though the listing is the asked product (P2-V4): the printer
// alone at a shop that also sells its Combo, a brand field that goes on after the asked brand, and a
// model code written together. The rules do not call them exact, since each form also fits another
// product; the search leaves them `unknown` for its judge (S§5.4 "A lenient reading never makes a
// listing `exact`"). `expected` is what the search gets (`openRejections`), `elsewhere` what every
// other caller gets: there nothing changed.
import type { MatchRelation } from '@agentic-dasher/shared';
import { S54_RULES, S54_RULINGS } from '../../match-title-rules/evidence.ts';
import type { Evidence, MatchAsked, MatchCase, MatchListing } from '../contract.ts';

const LIVE: Evidence = {
  kind: 'report',
  ref: 'search eval run dev-20261229-t1 of 2026-12-29, read by the diagnosis P2-V2',
};
const MADE: Evidence = {
  kind: 'report',
  ref: 'P2-V4, 2026-12-29: a near miss made from a listing of that run',
};

export interface LenientFormCase extends MatchCase {
  /** The verdict without the search's option: a watch's lookup, a sweep. */
  readonly elsewhere: MatchRelation;
}

const ask = (name: string, brand: string, model: string): MatchAsked => ({
  name,
  brand,
  model,
  mpn: null,
  gtin: null,
  mustHave: [],
  packQuantity: null,
});
const PRINTER = ask('Bambu Lab A1 mini', 'Bambu Lab', 'A1 mini');
const POWER_BANK = ask('Anker Prime Powerbank 20K 220W 20,000 mAh', 'Anker', 'Prime Powerbank 20K');
const DRILL = ask('Bosch Professional GSR 18V-65 cordless drill driver', 'Bosch', 'GSR 18V-65');
const HEADPHONES = ask('Sennheiser HD 600', 'Sennheiser', 'HD 600');

const item = (title: string, more: Partial<MatchListing> = {}): MatchListing => ({
  title,
  brand: null,
  mpn: null,
  gtin: null,
  variant: {},
  url: null,
  ...more,
});

/** Refused by the strict reading as `elsewhere`; the product to the lenient one. */
function opened(
  id: string,
  what: string,
  asked: MatchAsked,
  listing: MatchListing,
  elsewhere: MatchRelation,
  from: Evidence = LIVE,
): LenientFormCase {
  return {
    id,
    what,
    input: { asked, listing },
    expected: { relation: 'unknown' },
    elsewhere,
    from: [from, S54_RULES],
    label:
      'the right product, which only the lenient reading sees; S§5.4: it never confirms, so the ' +
      'search leaves it to the judge',
  };
}

/** Another product, or not told apart from one: refused for every caller. */
function refused(
  id: string,
  what: string,
  asked: MatchAsked,
  listing: MatchListing,
  relation: MatchRelation,
  label: string,
  from: Evidence = MADE,
): LenientFormCase {
  return {
    id,
    what,
    input: { asked, listing },
    expected: { relation },
    elsewhere: relation,
    from: [from, relation === 'variant' ? S54_RULINGS : S54_RULES],
    label,
  };
}

const BOTH = 'Bambu Lab A1 Mini 3D Printer and A1 Mini Combo';
const EITHER = 'Base Package or Combo Printer';

const combo: readonly LenientFormCase[] = [
  opened(
    'combo-only-in-the-options-name',
    'the option is called "Base Package or Combo Printer", and the base package is chosen',
    PRINTER,
    item('Bambu Lab A1 mini 3D Printer', { variant: { [EITHER]: 'A1 mini Base Package' } }),
    'variant',
  ),
  opened(
    'title-names-both-the-printer-is-chosen',
    'the title names the printer and its Combo, and the option says the printer',
    PRINTER,
    item(BOTH, { variant: { Variation: 'A1 Mini' } }),
    'variant',
  ),
  refused(
    'combo-chosen-under-the-same-option',
    'the same option with the Combo chosen',
    PRINTER,
    item('Bambu Lab A1 mini 3D Printer', { variant: { [EITHER]: 'A1 mini Combo Printer' } }),
    'variant',
    'the chosen value says Combo: another configuration',
  ),
  refused(
    'title-names-both-the-combo-is-chosen',
    'the same title with the Combo chosen',
    PRINTER,
    item(BOTH, { variant: { Variation: 'A1 Mini Combo' } }),
    'variant',
    'the chosen value says Combo: another configuration',
  ),
  refused(
    'value-names-the-combos-unit',
    'the value names the printer and the AMS lite, without the word Combo',
    PRINTER,
    item('Bambu Lab A1 mini 3D Printer', { variant: { [EITHER]: 'A1 mini AMS lite' } }),
    'variant',
    'the value says more than the asked model, so it is not the printer alone',
  ),
  refused(
    'title-names-the-model-once',
    '"A1 Mini and AMS Combo": one thing, and an option that only names the model',
    PRINTER,
    item('Bambu Lab A1 Mini and AMS Combo', { variant: { Model: 'A1 Mini' } }),
    'variant',
    'the title offers the Combo alone; the option says for which printer',
  ),
  refused(
    'title-names-both-nothing-is-chosen',
    'the title names both, and no option says which',
    PRINTER,
    item(BOTH, { variant: { Color: 'Grey' } }),
    'variant',
    'nothing says that the printer alone is sold',
  ),
];

const SOLIX = { brand: 'Anker SOLIX' };
const brand: readonly LenientFormCase[] = [
  opened(
    'brand-field-goes-on',
    'the maker\'s own page states the brand "Anker SOLIX" for an Anker Prime power bank',
    POWER_BANK,
    item('Anker Prime Power Bank (20K, 220W)', { ...SOLIX, gtin: '0194644239350' }),
    'other_line',
  ),
  refused(
    'the-title-is-of-the-line-too',
    'the title itself names SOLIX, a line of its own that was not asked for',
    POWER_BANK,
    item('Anker SOLIX Prime Power Bank (20K, 220W)', SOLIX),
    'other_line',
    'the listing says twice that it is of another line',
  ),
  refused(
    'the-title-does-not-name-the-brand',
    'only the field says Anker, and it says Anker SOLIX',
    POWER_BANK,
    item('Prime Power Bank (20K, 220W)', SOLIX),
    'other_line',
    'nothing but the field names the asked brand, and the field names another',
  ),
  refused(
    'made-for-the-brand',
    'the field says "Anker Compatible"',
    POWER_BANK,
    item('Anker Prime Power Bank (20K, 220W)', { brand: 'Anker Compatible' }),
    'other_line',
    'the field names whom the thing is made for, not who made it',
  ),
  refused(
    'another-power-bank-of-the-same-shop',
    'the Prime 26K under the same brand field',
    POWER_BANK,
    item('Anker Prime Power Bank (26K, 300W)', SOLIX),
    'other_line',
    'another size and another power: the field is not what refuses it',
  ),
];

const code: readonly LenientFormCase[] = [
  opened(
    'code-written-together',
    '"GSR18V-65" for "GSR 18V-65", in the title and in the option',
    DRILL,
    item('Bosch GSR18V-65 18V Professional Cordless Brushless Drill Driver 13mm (Bare Tool)', {
      variant: { Size: 'GSR18V-65 18V Professional' },
    }),
    'other_model',
  ),
  opened(
    'letters-and-number-written-together',
    '"HD600" for "HD 600"',
    HEADPHONES,
    item('Sennheiser HD600 Headphones'),
    'other_model',
    MADE,
  ),
  refused(
    'another-code-written-together',
    'the GSR18V-535FCB15 for the GSR 18V-65',
    DRILL,
    item('Bosch GSR18V-535FCB15 18V Drill/Driver with 5-In-1 Flexiclick System'),
    'other_model',
    'another model of the same series',
    LIVE,
  ),
  refused(
    'one-digit-away',
    'the GSR18V-55',
    DRILL,
    item('Bosch GSR18V-55 Professional Cordless Drill Driver'),
    'other_model',
    'another model of the same series',
  ),
  refused(
    'the-code-goes-on',
    'the GSR18V-65FC, which begins with the asked code',
    DRILL,
    item('Bosch GSR18V-65FC Professional Cordless Drill Driver'),
    'other_model',
    'the asked code is only the beginning of this one',
  ),
  refused(
    'the-code-goes-on-after-a-dash',
    'the GSR18V-65-25, which begins with the asked code',
    DRILL,
    item('Bosch GSR18V-65-25 Professional Cordless Drill Driver'),
    'other_model',
    'the asked code is only the beginning of this one',
  ),
];

export const lenientForms: readonly LenientFormCase[] = [...combo, ...brand, ...code];
