// The chosen option speaks before the title (S§5.4, P2-V6): one block per thing an option can say,
// each with the asked version chosen (still `exact`), the other one chosen, and an option that is
// about something else. Names are invented; the real pages are in the corpus (match-chosen-option).
import { describe, expect, it } from 'vitest';
import { MATCHER_VERSION } from '../../src/matching/index.ts';
import { decideMatch, MATCHER_VERSION as RULES_VERSION } from '../../src/matching/match.ts';
import type { MatchAsked, MatchListing } from '../../src/matching/types.ts';

type Ask = Partial<Omit<MatchAsked, 'mustHave'>> & {
  readonly name: string;
  readonly must?: Readonly<Record<string, string>>;
};
const ask = ({ must = {}, ...more }: Ask): MatchAsked => ({
  brand: 'Acme',
  model: null,
  mpn: null,
  gtin: null,
  packQuantity: null,
  ...more,
  mustHave: Object.entries(must).map(([attribute, value]) => ({ attribute, value })),
});
const page = (
  title: string,
  variant: Record<string, string>,
  more: Partial<MatchListing> = {},
): MatchListing => ({ title, brand: null, mpn: null, gtin: null, url: null, ...more, variant });

/** The relation, or the relation and the rule where this check decided. */
const verdict = (asked: Ask, listing: MatchListing): string => {
  const d = decideMatch({ asked: ask(asked), listing });
  return d.rule.includes('option_') ? `${d.relation}/${d.rule}` : d.relation;
};
const VARIANT = 'variant/option_other';
const MODEL = 'other_model/option_other';
const OPEN = 'unknown/option_open';

type Row = readonly [title: string, variant: Record<string, string>, expected: string];
function block(what: string, asked: Ask, rows: readonly Row[]): void {
  describe(`${what}: asked "${asked.name}"`, () => {
    it.each(rows)('%s, %o: %s', (title, variant, expected) => {
      expect(verdict(asked, page(title, variant))).toBe(expected);
    });
  });
}

const COMBO = 'Acme Q5S 3D Printer and Q5S Combo';
block('the Combo', { name: 'Acme Q5S Combo', model: 'Q5S Combo' }, [
  [COMBO, { Version: 'Q5S Combo' }, 'exact'],
  [COMBO, { Version: 'Q5S' }, VARIANT],
  [COMBO, { Version: 'Q5S 3D Printer' }, VARIANT],
  ['Acme Q5S Combo', { Version: 'Q5S' }, OPEN],
  [COMBO, { Style: 'Standard' }, OPEN],
  ['Acme Q5S Combo', { Style: 'Standard' }, 'exact'],
  [COMBO, { AMS: 'No' }, 'variant'],
  ['Acme Q5S Combo', { Combo: 'No' }, VARIANT],
  [COMBO, { AMS: 'Yes', Version: 'Q5S' }, 'exact'],
  [COMBO, { Version: 'Q5S + AMS' }, 'exact'],
  [COMBO, {}, 'exact'],
]);

block('a word such as Pro', { name: 'Acme Strato 3 Pro', model: 'Strato 3 Pro' }, [
  ['Acme Strato 3 / Strato 3 Pro', { Model: 'Strato 3 Pro' }, 'exact'],
  ['Acme Strato 3 / Strato 3 Pro', { Model: 'Strato 3' }, MODEL],
  ['Acme Strato 3 Pro', { Model: 'Strato 3' }, OPEN],
  ['Acme Strato 3 Pro', { Model: 'Strato 3 Pro Max' }, MODEL],
  ['Acme Strato 3 Pro', { Model: 'Max' }, OPEN],
  ['Acme Strato 3 Pro', { Colour: 'Black' }, 'exact'],
]);
block('the plain model', { name: 'Acme Strato 3', model: 'Strato 3' }, [
  ['Acme Strato 3', { Model: 'Strato 3' }, 'exact'],
  ['Acme Strato 3', { Model: 'Strato 3 Pro' }, MODEL],
  ['Acme Strato 3', { Version: '4' }, OPEN],
]);

block('a model code', { name: 'Acme ZX440X', model: 'ZX440X' }, [
  ['Acme ZX440X and ZX700', { Model: 'ZX440X' }, 'exact'],
  ['Acme ZX440X and ZX700', { Model: 'ZX700' }, MODEL],
  ['Acme ZX440X', { Controller: 'Acme RC-N2' }, 'exact'],
]);

block('an ending in no list', { name: 'Acme Verta Next', model: 'Verta Next' }, [
  ['Acme Verta Next / Verta Pop', { Model: 'Verta Next' }, 'exact'],
  ['Acme Verta Next / Verta Pop', { Model: 'Verta Pop' }, OPEN],
  ['Acme Verta Next / Verta Pop', { Model: 'Next' }, 'exact'],
  ['Acme Verta and Verta Next', { Model: 'Verta' }, OPEN],
  ['Acme Verta Next', { Model: 'Verta' }, 'exact'],
  ['Acme Verta Next', { Plan: 'Verta Care' }, 'exact'],
]);

block('storage', { name: 'Acme ZX440 2TB', model: 'ZX440' }, [
  ['Acme ZX440 1TB 2TB', { Capacity: '2 TB' }, 'exact'],
  ['Acme ZX440 1TB 2TB', { Capacity: '1 TB' }, VARIANT],
  ['Acme ZX440 2TB', { Capacity: '1 TB' }, VARIANT],
]);
block(
  'memory and storage',
  { name: 'Acme Book M3', model: 'Book M3', must: { ram: '16GB', storage: '512GB' } },
  [
    ['Acme Book M3', { Configuration: '16GB / 512GB' }, 'exact'],
    ['Acme Book M3', { Memory: '16GB', Storage: '512GB' }, 'exact'],
  ],
);
block('a screen', { name: 'Acme View C4 55 inch', model: 'View C4' }, [
  ['Acme View C4 55 inch 65 inch', { Size: '55"' }, 'exact'],
  ['Acme View C4 55 inch 65 inch', { Size: '65' }, VARIANT],
  ['Acme View C4', { Screen: '65 Zoll' }, VARIANT],
  ['Acme View C4 55 inch', { Screen: '54.6"' }, 'exact'],
  ['Acme View C4 55 inch', { Screen: '48.2"' }, VARIANT],
]);
block('a letter size', { name: 'Acme Runner 41', model: 'Runner 41', must: { size: 'S' } }, [
  ['Acme Runner 41', { Size: 'Small' }, 'exact'],
  ['Acme Runner 41 S / Runner 41 L', { Version: 'Runner 41 L' }, VARIANT],
]);
block('a letter size in the name', { name: 'Acme Runner 41 S Shoe' }, [
  ['Acme Runner 41 S Shoe', { Version: 'Runner 41 S' }, 'exact'],
  ['Acme Runner 41 S Shoe', { Version: 'Runner 41 L' }, VARIANT],
  ['Acme Runner 41 S Shoe', { Size: 'L' }, OPEN],
]);

block('the bare tool', { name: 'Acme DX793', must: { configuration: 'tool only' } }, [
  ['Acme DX793 Drill', { Option: 'Tool Only' }, 'exact'],
  ['Acme DX793 Drill', { Option: 'DX793 Kit with 2 x 5Ah batteries' }, VARIANT],
]);
block('the kit', { name: 'Acme DX793 kit', model: 'DX793' }, [
  ['Acme DX793 Drill Kit', { Option: '2 batteries' }, 'exact'],
  ['Acme DX793 Drill Kit', { Option: 'Tool-Only' }, VARIANT],
]);

block('a colour in the name', { name: 'Acme Strato 3 Black', model: 'Strato 3' }, [
  ['Acme Strato 3 Black White', { Colour: 'Black' }, 'exact'],
  ['Acme Strato 3 Black White', { Colour: 'White' }, VARIANT],
  ['Acme Strato 3 Black', { Colour: 'Red' }, OPEN],
]);
block('a material', { name: 'Acme PETG 1kg', model: 'PETG' }, [
  ['Acme PETG / ABS Filament 1kg', { Type: 'PETG' }, 'exact'],
  ['Acme PETG / ABS Filament 1kg', { Type: 'ABS' }, MODEL],
  ['Acme PETG Filament 1kg', { Quantity: '1 pc' }, 'exact'],
]);
block('a grade of it', { name: 'Acme PLA 1kg', model: 'PLA' }, [
  ['Acme PLA Filament 1kg', { Material: 'PLA' }, 'exact'],
  ['Acme PLA Filament 1kg', { Material: 'PLA+' }, VARIANT],
  ['Acme PLA Filament 1kg', { Material: 'Silk PLA' }, VARIANT],
]);
block('a colour with a word of a filament line', { name: 'Acme PETG 1kg', model: 'PETG' }, [
  ['Acme PETG Filament 1kg', { Color: 'Galaxy Black' }, 'exact'],
  ['Acme PETG Filament 1kg', { Farbe: 'Neon Green' }, 'exact'],
  ['Acme PETG / Galaxy PETG 1kg', { Color: 'Galaxy Black' }, 'variant'],
  ['Acme PETG Filament 1kg', { Color: 'Galaxy PETG Black' }, VARIANT],
  ['Acme PETG Filament 1kg', { Type: 'Galaxy' }, OPEN],
]);
block('a thousand with a point', { name: 'Acme Bank 20K 220W', model: 'Bank 20K' }, [
  ['Acme Bank (20K, 220W)', { Kapazität: '20.000 mAh' }, 'exact'],
  ['Acme Bank (20K, 220W)', { Kapazität: '10.000 mAh' }, MODEL],
]);
block('a word that ends the asked code', { name: 'Acme 305XL Black Ink', model: '305XL' }, [
  ['Acme 305XL Black Ink', { Size: 'XL' }, 'exact'],
  ['Acme 305XL Black Ink', { Size: 'Max' }, OPEN],
]);
block('a colour called Ultra', { name: 'Acme Strato 3', model: 'Strato 3' }, [
  ['Acme Strato 3', { Color: 'Ultra White' }, 'exact'],
  ['Acme Strato 3', { Color: 'Strato 3 Ultra White' }, MODEL],
  ['Acme Strato 3', { Style: 'Ultra White' }, OPEN],
]);
block('a year', { name: 'Acme Strato 3', model: 'Strato 3' }, [
  ['Acme Strato 3 (2024)', { Model: '2024' }, 'exact'],
  ['Acme Strato 3', { Model: '2020' }, OPEN],
  ['Acme Strato 3 2020 / 2024', { Model: '2020' }, 'other_model'],
]);
block('what it works with', { name: 'Acme Keys K2', model: 'Keys K2' }, [
  ['Acme Keys K2', { Platform: 'PC / Mac' }, 'exact'],
  ['Acme Keys K2', { Version: 'Keys K2 for Mac' }, VARIANT],
]);
block('a size that shares the number', { name: 'Acme Runner 41', model: 'Runner 41' }, [
  ['Acme Runner 41', { Size: 'EU 41' }, 'exact'],
  ['Acme Runner 41 / 40', { Size: 'Runner 40' }, MODEL],
]);
block('a German matt', { name: 'Acme PLA Matte 1kg', model: 'PLA Matte' }, [
  ['Acme PLA Matte 1kg', { Typ: 'PLA Matt' }, 'exact'],
  ['Acme PLA Basic / PLA Matte 1kg', { Typ: 'PLA Basic' }, VARIANT],
]);
block('a case beside the model', { name: 'Acme Buds 2 USB-C', model: 'Buds 2' }, [
  ['Acme Buds 2 USB-C', { Style: 'MagSafe Case (USB-C)' }, 'exact'],
  ['Acme Buds 2 USB-C', { Style: 'Buds Lite' }, OPEN],
]);
block('a charge near the thousand', { name: 'Acme Bank 20K', model: 'Bank 20K' }, [
  ['Acme Bank 20K', { Capacity: '20,100mAh' }, 'exact'],
  ['Acme Bank 20K', { Capacity: '26,800mAh' }, MODEL],
]);
block('a band beside the watch', { name: 'Acme Watch 9 46mm', model: 'Watch 9' }, [
  ['Acme Watch 9 46mm', { 'Band Size': 'S/M - fits 140-190mm wrists' }, 'exact'],
  ['Acme Watch 9 46mm', { 'Case Size': '42mm' }, VARIANT],
  ['Acme Watch 9 (42mm / 46mm)', { 'Case & Band Size': '42mm S/M' }, VARIANT],
  ['Acme Watch 9 (42mm / 46mm)', { 'Band Size': '42mm - fits 130-180mm wrists' }, VARIANT],
  ['Acme Watch 9 (42mm / 46mm)', { 'Case & Band Size': '46mm M/L' }, 'exact'],
  ['Acme Watch 9 46mm', { 'Band Size': '46mm - fits 140-190mm wrists' }, 'exact'],
  ['Acme Watch 9 46mm', { 'Band Size': 'M/L' }, 'exact'],
  ['Acme Watch 9 46mm', { 'Band Width': '22mm' }, 'exact'],
  ['Acme Watch 9 46mm', { 'Strap Length': '14-19 cm' }, 'exact'],
  ['Acme Watch 9 46mm', { 'Band Size': '44/45/46/49mm' }, 'exact'],
  ['Acme Watch 9 (42mm / 46mm)', { Strap: '42mm Sport Loop' }, OPEN],
  // The option's name says that a size is meant, so the title need not offer it: another version where
  // the name has a word for size, open where it only has the case.
  ['Acme Watch 9 46mm', { 'Band Size': '42mm M/L' }, VARIANT],
  ['Acme Watch 9 46mm', { 'Case & Band': '42mm Black' }, OPEN],
  ['Acme Watch 9 46mm', { 'Case Width & Band': '42mm' }, OPEN],
  ['Acme Watch 9 46mm', { 'Gehäuse & Armband': '42mm' }, OPEN],
  ['Acme Watch 9 46mm', { 'Armband Länge': '32mm' }, 'exact'],
  // A case is 30 to 60 mm, both included.
  ['Acme Watch 9 46mm', { 'Band Size': '20mm' }, 'exact'],
  ['Acme Watch 9 46mm', { 'Band Size': '30mm' }, VARIANT],
  ['Acme Watch 9 46mm', { 'Band Size': '60mm' }, VARIANT],
  // 42 g in the title offers no 42 mm.
  ['Acme Watch 9 46mm 42g', { Strap: '42mm Sport Loop' }, 'exact'],
]);
block('a band asked for itself', { name: 'Acme Sport Band 22mm', model: 'Sport Band' }, [
  ['Acme Sport Band 22mm', { 'Band Width': '20mm' }, OPEN],
]);
block('a band option that gives storage', { name: 'Acme Watch 9 32GB', model: 'Watch 9' }, [
  ['Acme Watch 9 32GB', { 'Band & Storage': '64GB Black' }, VARIANT],
]);
block('a strap 30mm wide and more', { name: 'Acme Watch 9 42mm', model: 'Watch 9' }, [
  ['Acme Watch 9 42mm', { 'Strap Width': '32mm' }, 'exact'],
  ['Acme Watch 9 42mm', { 'Strap Length': '115/60mm' }, 'exact'],
]);
block('a strap with a lens', { name: 'Acme Lens 50mm F1.8', model: 'Lens 50mm F1.8' }, [
  ['Acme Lens 50mm F1.8', { Strap: '38mm wide' }, 'exact'],
]);
block('a length beside the diameter', { name: 'Acme PLA 1.75mm 1kg', model: 'PLA' }, [
  ['Acme PLA 1.75mm 1kg', { Length: '330m' }, 'exact'],
  ['Acme PLA 1.75mm 1kg', { 'Gross Weight': '1.25kg' }, 'exact'],
  ['Acme PLA 1kg', { Diameter: '2.85mm' }, VARIANT],
]);
block('an edition', { name: 'Acme Play 5 Digital Edition', model: 'Play 5 Digital Edition' }, [
  ['Acme Play 5 Disc / Digital Edition', { Edition: 'Digital Edition' }, 'exact'],
  ['Acme Play 5 Disc / Digital Edition', { Edition: 'Disc Edition' }, VARIANT],
  ['Acme Play 5 Digital Edition', { Edition: 'US Edition' }, 'exact'],
]);
block('a heatsink', { name: 'Acme ZX440 2TB', model: 'ZX440' }, [
  ['Acme ZX440 2TB', { Style: 'Without Heatsink' }, 'exact'],
  ['Acme ZX440 2TB', { Style: 'With Heatsink' }, VARIANT],
  ['Acme ZX440 2TB', { Heatsink: 'No' }, 'exact'],
]);
block('a pack', { name: 'Acme Hue E27 4 pack', model: 'Hue E27' }, [
  ['Acme Hue E27 4 pack', { Quantity: '4 Pack' }, 'exact'],
  ['Acme Hue E27 4 pack', { Quantity: '2 Pack' }, VARIANT],
]);
block('a layout', { name: 'Acme Keys K2 QWERTZ', model: 'Keys K2' }, [
  ['Acme Keys K2 QWERTZ QWERTY', { Version: 'QWERTZ' }, 'exact'],
  ['Acme Keys K2 QWERTZ QWERTY', { Version: 'QWERTY' }, VARIANT],
]);
block('a connector', { name: 'Acme Buds 2 USB-C', model: 'Buds 2' }, [
  ['Acme Buds 2 USB-C / Lightning', { Version: 'USB-C' }, 'exact'],
  ['Acme Buds 2 USB-C / Lightning', { Version: 'Lightning' }, VARIANT],
]);

describe('what an option about something else says', () => {
  it.each<Record<string, string>>([
    { Condition: 'Pro refurbished' },
    { Warranty: '2 years Plus' },
    { Adapter: '65W' },
    { Region: 'Max' },
    { Title: 'Default Title' },
    { Version: ' ' },
  ])('%o changes nothing', (variant) => {
    const asked = { name: 'Acme Charge 7 30W', model: 'Charge 7' };
    expect(verdict(asked, page('Acme Charge 7 30W', variant))).toBe('exact');
  });
});

describe('beside the other evidence', () => {
  const gtin = '4006381333931';
  const asked = { name: 'Acme Q5S Combo', model: 'Q5S Combo', gtin };

  it('an equal barcode and an option for another version decide nothing', () => {
    expect(verdict(asked, page(COMBO, { Version: 'Q5S' }, { gtin }))).toBe(
      'unknown/gtin_vs_option_other',
    );
    expect(verdict(asked, page(COMBO, { Version: 'Q5S Combo' }, { gtin }))).toBe('exact');
  });

  it('an asked name that itself offers both versions says nothing about which', () => {
    // A watch on a pasted link asks by its page's title for a replacement (S§5.8).
    for (const Version of ['Q5S', 'Q5S Combo']) {
      expect(verdict({ name: COMBO }, page(COMBO, { Version }))).toBe('exact');
    }
  });

  it('closes a rejection opened for a search only when it is clear', () => {
    const drive = ask({ name: 'Acme NV90X SSD 2TB', model: 'NV90X' });
    const opened = (variant: Record<string, string>) =>
      decideMatch(
        { asked: drive, listing: page('Acme NV90X M.2 SSD 2TB', variant) },
        { openRejections: true },
      );
    expect(opened({}).rule).toBe('lenient_only');
    expect(opened({ Capacity: '2TB' }).rule).toBe('lenient_only');
    expect(opened({ Bundle: 'NV90X with 1TB' }).relation).toBe('other_model');
    expect(opened({ Extra: '1TB' }).rule).toBe('lenient_only');
  });

  it('never gives an exact: the title rules refuse first', () => {
    const plain = { name: 'Acme Q5S', model: 'Q5S' };
    expect(verdict(plain, page(COMBO, { Version: 'Q5S Combo' }))).toBe('variant');
    expect(verdict(plain, page('Acme Q6S', { Version: 'Q5S' }))).toBe('other_model');
  });
});

describe('the version', () => {
  it('has a part for the rules and a part for this check, in the form a stored version takes', () => {
    expect(MATCHER_VERSION.startsWith(`${RULES_VERSION}.`)).toBe(true);
    expect(MATCHER_VERSION).toMatch(/^[A-Za-z0-9._-]{1,64}$/);
  });
});
