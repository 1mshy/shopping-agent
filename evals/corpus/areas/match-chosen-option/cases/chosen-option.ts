// The chosen option speaks before the title (P2-V6). Each group has the asked version chosen, which
// stays `exact`, and its nearest misses: the other version chosen, which is refused, and an option
// that does not clearly say which version it is, which is `unknown`.
import type { MatchRelation } from '@agentic-dasher/shared';
import { S54_JUDGE, S54_RULES, S54_RULINGS } from '../../match-title-rules/evidence.ts';
import type { Evidence, MatchAsked, MatchCase } from '../contract.ts';

const GOLD: Evidence = {
  kind: 'review',
  ref: 'evals/gold matcher-v1, dev split: the label of the listing',
};
const MADE: Evidence = {
  kind: 'report',
  ref: 'P2-V6, 2026-12-29: made for the unit; which version is sold follows from the option',
};

const ask = (
  name: string,
  brand: string,
  model: string,
  must: Readonly<Record<string, string>> = {},
): MatchAsked => ({
  name,
  brand,
  model,
  mpn: null,
  gtin: null,
  mustHave: Object.entries(must).map(([attribute, value]) => ({ attribute, value })),
  packQuantity: null,
});

function chosen(
  id: string,
  what: string,
  asked: MatchAsked,
  title: string,
  variant: Readonly<Record<string, string>>,
  relation: MatchRelation,
  label: string,
  from: Evidence = MADE,
): MatchCase {
  return {
    id,
    what,
    input: { asked, listing: { title, brand: null, mpn: null, gtin: null, variant, url: null } },
    expected: { relation },
    from: [from, relation === 'variant' ? S54_RULINGS : S54_RULES, S54_JUDGE],
    label,
  };
}

const P1S_COMBO = ask('Bambu Lab P1S Combo', 'Bambu Lab', 'P1S Combo');
const P1S_BOTH = 'Bambu Lab P1S 3D Printer and P1S Combo';
const P1S_OR = 'Bambu Lab P1S 3D Printer or P1S AMS Combo';
const A1_MINI = ask('Bambu Lab A1 mini', 'Bambu Lab', 'A1 mini', {
  configuration: 'printer only, without AMS lite',
});

const combo: readonly MatchCase[] = [
  chosen(
    'combo-asked-printer-chosen',
    'the title names the printer and its Combo, and the printer is chosen',
    P1S_COMBO,
    P1S_BOTH,
    { Version: 'P1S' },
    'variant',
    'the price is the printer alone; the Combo was asked for',
  ),
  chosen(
    'combo-asked-printer-chosen-in-words',
    'the same, with the kind of product in the option',
    P1S_COMBO,
    P1S_BOTH,
    { Version: 'P1S 3D Printer' },
    'variant',
    'the price is the printer alone; the Combo was asked for',
  ),
  chosen(
    'combo-asked-combo-chosen',
    'a real page of both, with the Combo chosen',
    P1S_COMBO,
    P1S_OR,
    { Version: 'P1S 3D Printer + AMS Combo' },
    'exact',
    'the option names the Combo',
    GOLD,
  ),
  chosen(
    'combo-asked-printer-or-combo',
    'the same title, which says "or", with the printer chosen',
    P1S_COMBO,
    P1S_OR,
    { Version: 'P1S 3D Printer' },
    'unknown',
    'the title rules leave a Combo behind "or" open, and this check never makes a verdict firmer',
  ),
  chosen(
    'combo-asked-its-unit-chosen',
    'the option names the printer with the unit that makes it the Combo',
    P1S_COMBO,
    P1S_BOTH,
    { Version: 'P1S + AMS' },
    'exact',
    'the AMS is what the Combo adds',
  ),
  chosen(
    'combo-title-model-in-the-option',
    'the title names the Combo alone, and the option only the model',
    P1S_COMBO,
    'Bambu Lab P1S Combo',
    { Model: 'P1S' },
    'unknown',
    'the option may only name the printer the page is about',
  ),
  chosen(
    'combo-asked-standard-chosen',
    'an option "Standard" where the title offers both',
    P1S_COMBO,
    P1S_BOTH,
    { Style: 'Standard' },
    'unknown',
    'most likely the printer alone, and nothing says so',
  ),
  chosen(
    'printer-asked-printer-chosen',
    'the printer asked for and chosen, the unit left out in words',
    A1_MINI,
    'Bambu Lab A1 Mini 3D Printer or A1 Mini AMS-Lite Combo',
    { Version: 'A1 Mini 3D Printer (without AMS-Lite)' },
    'exact',
    'the option names the asked printer without the unit',
    GOLD,
  ),
  chosen(
    'printer-asked-combo-chosen',
    'the printer asked for, and the Combo chosen',
    A1_MINI,
    'Bambu Lab A1 Mini 3D Printer or A1 Mini AMS-Lite Combo',
    { Version: 'A1 Mini AMS-Lite Combo' },
    'variant',
    'the price is the Combo',
  ),
];

const BUDS_PRO = ask('Samsung Galaxy Buds 3 Pro', 'Samsung', 'Galaxy Buds 3 Pro');
const VERTUO = ask('Nespresso Vertuo Next', 'Nespresso', 'Vertuo Next');
const SSD = ask('Samsung 990 Pro 2TB', 'Samsung', '990 Pro');

const versions: readonly MatchCase[] = [
  chosen(
    'pro-asked-plain-chosen',
    'the Pro asked for, and the plain model chosen',
    BUDS_PRO,
    'Samsung Galaxy Buds 3 / Galaxy Buds 3 Pro',
    { Model: 'Galaxy Buds 3' },
    'other_model',
    'the option names the model without the Pro the title also offers',
  ),
  chosen(
    'pro-asked-pro-chosen',
    'the same page with the Pro chosen',
    BUDS_PRO,
    'Samsung Galaxy Buds 3 / Galaxy Buds 3 Pro',
    { Model: 'Galaxy Buds 3 Pro' },
    'exact',
    'the option names the asked model',
  ),
  chosen(
    'plain-asked-pro-chosen',
    'the title names the plain model alone, and the option the Pro',
    ask('Samsung Galaxy Buds 3', 'Samsung', 'Galaxy Buds 3'),
    'Samsung Galaxy Buds 3',
    { Model: 'Galaxy Buds 3 Pro' },
    'other_model',
    'the option names another model, whatever the title says',
  ),
  chosen(
    'front-of-the-name-left-out',
    'an option that shortens the name from the front',
    ask('Apple iPhone 16 Pro Max 256GB', 'Apple', 'iPhone 16 Pro Max'),
    'Apple iPhone 16 Pro / 16 Pro Max',
    { Model: '16 Pro Max', Storage: '256GB' },
    'exact',
    'the option names the asked model as shops write it',
  ),
  chosen(
    'other-ending-chosen',
    'another machine of the line, told apart by a word no list has',
    VERTUO,
    'Nespresso Vertuo Next / Vertuo Pop',
    { Machine: 'Vertuo Pop' },
    'unknown',
    'the option starts the asked name and ends it otherwise',
  ),
  chosen(
    'asked-ending-chosen',
    'the same page with the asked machine chosen',
    VERTUO,
    'Nespresso Vertuo Next / Vertuo Pop',
    { Machine: 'Vertuo Next' },
    'exact',
    'the option names the asked machine',
  ),
];

const amounts: readonly MatchCase[] = [
  chosen(
    'capacity-other-chosen',
    'a title that lists every capacity, and another one chosen',
    SSD,
    'Samsung 990 Pro 1TB 2TB 4TB',
    { Capacity: '4 TB' },
    'variant',
    'another capacity is a variant',
  ),
  chosen(
    'capacity-asked-chosen',
    'the same page with the asked capacity chosen',
    SSD,
    'Samsung 990 Pro 1TB 2TB 4TB',
    { Capacity: '2 TB', Interface: 'PCIe 4.0' },
    'exact',
    'the option gives the asked capacity',
  ),
  chosen(
    'heatsink-chosen',
    'the bare SSD asked for, and the one with a heatsink chosen',
    SSD,
    'Samsung 990 Pro 2TB NVMe',
    { Style: 'With Heatsink' },
    'variant',
    'a heatsink the asked name does not mention makes a variant',
  ),
  chosen(
    'screen-other-chosen',
    'a television in two sizes, and the other one chosen',
    ask('LG C4 55 inch', 'LG', 'C4'),
    'LG C4 OLED TV 55 inch 65 inch',
    { Size: '65"' },
    'variant',
    'another screen size is a variant',
  ),
  chosen(
    'screen-asked-chosen',
    'the same page with the asked size chosen',
    ask('LG C4 55 inch', 'LG', 'C4'),
    'LG C4 OLED TV 55 inch 65 inch',
    { Size: '55"', Bracket: 'No' },
    'exact',
    'the option gives the asked size',
  ),
];

const DRILL = ask('Milwaukee M18 FPD3 kit', 'Milwaukee', 'M18 FPD3', {
  configuration: 'kit with 2 batteries',
});
const PLA = ask('Sunlu PLA 1kg', 'Sunlu', 'PLA');
const CHARGER = ask('UGREEN Nexode 100W', 'UGREEN', 'Nexode 100W');

const inTheBox: readonly MatchCase[] = [
  chosen(
    'kit-asked-bare-tool-chosen',
    'the kit asked for, and the bare tool chosen',
    DRILL,
    'Milwaukee M18 FPD3 Hammer Drill',
    { Option: 'Bare Tool' },
    'variant',
    'the tool alone, without the batteries asked for',
  ),
  chosen(
    'kit-asked-kit-chosen',
    'the same page with the kit chosen',
    DRILL,
    'Milwaukee M18 FPD3 Hammer Drill',
    { Option: 'Kit with 2 x 5Ah batteries' },
    'exact',
    'the option names the batteries asked for',
  ),
  chosen(
    'colour-in-the-name-other-chosen',
    'a colour in the asked name, and the other one the title offers chosen',
    ask('Fitbit Charge 6 Black', 'Fitbit', 'Charge 6'),
    'Fitbit Charge 6 Black / White',
    { Colour: 'White' },
    'variant',
    'another colour is a variant',
  ),
  chosen(
    'material-other-chosen',
    'filament in two materials, and the other one chosen',
    PLA,
    'Sunlu PLA / PETG Filament 1kg',
    { Material: 'PETG' },
    'other_model',
    'another material is another product',
  ),
  chosen(
    'material-asked-chosen',
    'the same page with the asked material chosen',
    PLA,
    'Sunlu PLA / PETG Filament 1kg',
    { Material: 'PLA', Colour: 'Black' },
    'exact',
    'the option names the asked material',
  ),
  chosen(
    'option-beside-the-product',
    'options about the sale or about something in the box',
    CHARGER,
    'UGREEN Nexode 100W USB C Charger',
    { Cable: '60W 1m', Condition: 'Pro refurbished', Colour: 'Grey' },
    'exact',
    'a cable and a condition say nothing of which charger it is',
  ),
];

export const chosenOption: readonly MatchCase[] = [...combo, ...versions, ...amounts, ...inTheBox];
