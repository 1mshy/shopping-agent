// The asked side as a search's planner writes it (P2-M1), against titles two live runs of the search
// eval read on 2026-12-22 (the stores left out). Not ported from the predecessor. The planner named
// one drive "WD_BLACK SN850X 2 TB" in two countries and "WD_BLACK SN850X 2 TB NVMe SSD" in the
// third, and the third search refused the right drive at four shops: a category word before a part
// number, a part number after the model, and "M.2" each read as another model; two more shops were
// refused because their brand field was not written "Western Digital".
//
// The answer (S§5.4): the rules do not call these titles exact, since the same readings also take
// other products for the asked one; the search leaves them `unknown` for its judge. `expected` is
// what the search gets (`openRejections`), `elsewhere` what every other caller gets.

import type { MatchRelation } from '@agentic-dasher/shared';
import { S54_JUDGE, S54_RULES } from '../../match-title-rules/evidence.ts';
import {
  type Evidence,
  listing,
  type MatchAsked,
  type MatchCase,
  type MatchListing,
} from '../contract.ts';

const LIVE: Evidence = {
  kind: 'report',
  ref: 'search eval, live runs live-1 and live-2 of 2026-12-22 (sn850x-2tb in CA, US and DE)',
};
const DIAGNOSIS: Evidence = {
  kind: 'report',
  ref: 'P2-M1 diagnosis of 2026-12-22: matcher-t12.4 on the same title under another asked name',
};
const gold = (id: string, relation: string): Evidence => ({
  kind: 'review',
  ref: `evals/gold/sets/matcher-v1 (dev split) ${id}: labelled ${relation}`,
});

/** The drive as the planner asked for it: brand, model and capacity, no MPN and no GTIN. */
export function drive(name: string, more: Partial<MatchAsked> = {}): MatchAsked {
  return {
    name,
    brand: 'Western Digital',
    model: 'SN850X',
    mpn: null,
    gtin: null,
    mustHave: [{ attribute: 'capacity', value: '2 TB' }],
    packQuantity: null,
    ...more,
  };
}

export const PLANNED = 'WD_BLACK SN850X 2 TB';

/**
 * Every title of the drive's searches in the two runs, once. `brand` is a brand field the store may
 * state (null: the store's reader gives none); the two shops read by JSON-LD were refused on theirs,
 * which the runs did not record.
 */
export const DRIVE_TITLES = {
  heatsinkPartNumber:
    'WD_BLACK SN850X NVMe SSD WDS200T2XHE - SSD - 2 TB - interna - M.2 2280 - PCIe 4.0 x4 (NVMe)',
  spanish: 'Disco Ssd Western Digital Wd Black Sn850x 2tb M.2 2280 Pcie 4.0',
  partNumberFirst: 'WDS200T2X0E - Western Digital 2TB WD BLACK SN850X NVME SSD GEN 4 PCIE M.2 2280',
  noModel: '2TB WD BLACK M.2 PCIE GEN4 .',
  oneTerabyte:
    'WD_BLACK SN850X NVMe SSD WDS100T2XHE - SSD - 1 TB - interna - M.2 2280 - PCIe 4.0 x4 (NVMe)',
  gamingHeatsink: 'WD Black SN850X Gaming M.2 2280 NVMe SSD with Heatsink',
  partNumberAfterBrand:
    'Western Digital WDS200T2X0E 2TB WD Black SN850X M.2 2280 PCIe NVMe 4.0 Solid State Drive',
  partNumberAfterModel:
    'WD_BLACK SN850X WDS200T2X0E - SSD - encrypted - 2 TB - internal - M.2 2280 - PCIe 4.0 x4 ' +
    '(NVMe) - TCG Opal Encryption 2.01',
  retailPartNumber:
    'WD_BLACK SN850X NVMe SSD WDBB9G0020BNC - SSD - 2 TB - interna - M.2 2280 - PCIe 4.0 (NVMe) ' +
    '- preto',
  partNumberTwice:
    'WD Black SN850X WDS200T2X0E-00BCA0 2 TB Solid State Drive - M.2 2280 Internal - PCI Express ' +
    'NVMe (PCI Express NVMe 4.0 x4) WDS200T2X0E-00BCA0',
  featureList:
    'WD_BLACK SN850X 2TB SSD, M.2 2280 NVMe SSD, Read speeds up to 7300 MB/s, Write speeds up to ' +
    '6,600 MB/s, Gaming Expansion SSD, PCIe Gen4 NVMe, High Performance Internal SSD, Black',
  german:
    '✔️ WD_BLACK SN850X NVMe SSD 2 TB interne SSD (Gaming Speicher, PCIe Gen4-Technologie, Lesen ' +
    '7.300 MB/s, Schreiben 6.600 MB/s) Schwarz',
  bare: 'WD_BLACK SN850X 2 TB',
  thousandGigabytes:
    'Western Digital Black SN850X M.2 1000 GB PCI Express 4.0 NVMe \u200eWDS100T2X0E',
  brandFieldFirst: 'WD Black SN850X 2TB PCIe Gen4 NVMe M.2 SSD',
  brandFieldSecond: 'WD Black SN850X M.2 NVMe 2 TB SSD',
  withoutHeatsink: 'WD_Black SN850X 2TB NVMe PCIe 4.0 x4 M.2 Internal Gaming SSD Without Heatsink',
  categoryFirst: 'NVMe SSD Western Digital WD_BLACK SN850X 2TB - PCIe Gen4, Up to 7300 MB/s',
  withHeatsink: 'Western Digital WD_BLACK SN850X 2TB M.2 NVMe SSD with Heatsink',
} as const;

export interface SearchNameCase extends MatchCase {
  /** The verdict without the search's option: a watch's lookup, a sweep. */
  readonly elsewhere: MatchRelation;
}

/** What the search gets and what every other caller does. */
type Verdicts = readonly [search: MatchRelation, elsewhere: MatchRelation];

function found(
  id: string,
  what: string,
  asked: MatchAsked,
  l: MatchListing,
  [relation, elsewhere]: Verdicts,
  label: string,
  from: readonly Evidence[] = [LIVE],
): SearchNameCase {
  return { id, what, input: { asked, listing: l }, expected: { relation }, elsewhere, from, label };
}

const EXACT: Verdicts = ['exact', 'exact'];
/** Another model or line to the strict reading, the product to the lenient one. */
const OPENED_MODEL: Verdicts = ['unknown', 'other_model'];
const OPENED_LINE: Verdicts = ['unknown', 'other_line'];
const RIGHT_DRIVE =
  'the title names the asked brand, model and capacity and no other product; S§5.4: exact on ' +
  'positive evidence';
const OPEN =
  'the right product, which only a lenient reading sees; S§5.4: such a reading never confirms, so ' +
  'the search leaves it to the judge';
const T = DRIVE_TITLES;
const US_NAME = 'WD_BLACK SN850X 2 TB NVMe SSD';
const plain = (name: string) => drive(name, { mustHave: [] });

/** The smallest forms: what one word more in the name, or in the title, changes. */
const smallest: readonly SearchNameCase[] = (
  [
    [
      'category-word-before-a-part-number',
      'WD_BLACK SN850X SSD',
      'WD_BLACK SN850X SSD WDS200T2X0E',
      OPENED_MODEL,
    ],
    [
      'part-number-without-the-category-word',
      'WD_BLACK SN850X',
      'WD_BLACK SN850X SSD WDS200T2X0E',
      EXACT,
    ],
    ['part-number-after-the-model', 'WD_BLACK SN850X', 'WD_BLACK SN850X WDS200T2X0E', OPENED_MODEL],
    ['part-number-in-brackets', 'WD_BLACK SN850X', 'WD_BLACK SN850X (WDS200T2X0E)', EXACT],
    ['form-factor-after-the-model', 'WD_BLACK SN850X', 'WD Black SN850X M.2 SSD', OPENED_MODEL],
    ['form-factor-after-the-capacity', 'WD_BLACK SN850X', 'WD Black SN850X 2TB M.2 SSD', EXACT],
  ] as const
).map(([id, name, title, verdicts]) =>
  found(
    id,
    `"${title}" for "${name}"`,
    plain(name),
    listing(title),
    verdicts,
    verdicts === EXACT ? RIGHT_DRIVE : OPEN,
    // The shortened title is this unit's; the live titles it was cut from are the cases below.
    [LIVE, DIAGNOSIS, S54_RULES],
  ),
);

const live: readonly SearchNameCase[] = [
  found(
    'us-name-part-number-after-the-brand',
    'the part number after "Western Digital", the asked name ending in "NVMe SSD"',
    drive(US_NAME),
    listing(T.partNumberAfterBrand),
    OPENED_MODEL,
    OPEN,
  ),
  found(
    'us-name-part-number-after-the-model',
    'the part number right after the model',
    drive(US_NAME),
    listing(T.partNumberAfterModel),
    OPENED_MODEL,
    OPEN,
  ),
  found(
    'us-name-retail-part-number-after-ssd',
    'the retail part number after "SSD", a word the asked name ends in',
    drive(US_NAME),
    listing(T.retailPartNumber),
    OPENED_MODEL,
    OPEN,
    [LIVE, gold('sn850x-2tb-s07 (MPN WDBB9G0020BNC-WRSN)', 'exact')],
  ),
  found(
    'us-name-part-number-with-a-suffix',
    'the part number with its suffix after the model and again at the end',
    drive(US_NAME),
    listing(T.partNumberTwice),
    OPENED_MODEL,
    OPEN,
  ),
  found(
    'form-factor-then-another-capacity',
    '"M.2" after the model, then 1000 GB for the asked 2 TB',
    drive(PLANNED),
    listing(T.thousandGigabytes),
    ['other_model', 'other_model'],
    'the asked model in another capacity (1000 GB), so a variant (S§5.4); the strict reading takes ' +
      '"M.2" for another model. Not the product either way, so nothing is opened',
  ),
  found(
    'form-factor-is-no-model',
    'a title that names the line and "M.2" and no model',
    drive(PLANNED),
    listing(T.noModel),
    ['other_model', 'other_model'],
    'nothing names the asked model, so no reading says it is the product and the rejection ("M.2" ' +
      'read as another model) stands',
    [LIVE, S54_JUDGE],
  ),
];

/** The guard: the SN850 is the drive before the SN850X. */
const shorter: readonly SearchNameCase[] = [
  ['shorter-code-after-the-brand', 'Western Digital SN850 2TB'],
  ['shorter-code-after-the-capacity', 'WD_BLACK 2TB SN850'],
].map(([id = '', title = '']) =>
  found(
    id,
    `"${title}" for an SN850X`,
    drive(PLANNED),
    listing(title),
    ['unknown', 'unknown'],
    'the title’s code is the asked one without its last letter: a family name some stores shorten ' +
      'or, as here, an older model; S§5.4: a match needs positive evidence, so the code tiers do ' +
      'not decide',
    [DIAGNOSIS, S54_JUDGE],
  ),
);

const brandField: readonly SearchNameCase[] = [
  ...(['WD', 'WD_BLACK', 'WD Black'] as const).flatMap((brand, i) =>
    (
      [
        ['first', T.brandFieldFirst],
        ['second', T.brandFieldSecond],
      ] as const
    ).map(([which, title]) =>
      found(
        `brand-field-short-name-${i + 1}-${which}`,
        `a brand field "${brand}" for Western Digital`,
        drive(PLANNED),
        listing(title, { brand }),
        OPENED_LINE,
        `${OPEN}; "${brand}" is the brand's own short name`,
        [
          LIVE,
          gold('sn850x-2tb-s01, -s03 and -s07 (fields "WD_BLACK", "WD", "WD BLACK")', 'exact'),
        ],
      ),
    ),
  ),
  found(
    'brand-field-both-names',
    'a brand field that gives both names, each in the asked brand or name',
    drive(PLANNED),
    listing(T.brandFieldFirst, { brand: 'Western Digital (WD)' }),
    OPENED_LINE,
    `${OPEN}; every word of the field is asked`,
    [LIVE, DIAGNOSIS],
  ),
  ...(['SanDisk', 'Western Digital Technologies'] as const).map((brand, i) =>
    found(
      `brand-field-other-word-${i + 1}`,
      `a brand field "${brand}"`,
      drive(PLANNED),
      listing(T.brandFieldFirst, { brand }),
      ['other_line', 'other_line'],
      'the field has a word that is in neither the asked brand nor the asked name, so the rules ' +
        'keep reading it as another brand (unchanged)',
      [DIAGNOSIS, S54_RULES],
    ),
  ),
  found(
    'brand-field-half-of-the-asked-brand',
    'a brand field "PHILIPS" for the asked brand "Philips Sonicare"',
    drive('Philips Sonicare ProtectiveClean 4100', {
      brand: 'Philips Sonicare',
      model: 'ProtectiveClean 4100',
      mustHave: [{ attribute: 'colour', value: 'Black' }],
    }),
    listing('Philips Sonicare 4100 Electric Toothbrush (HX3681/24) - Black', { brand: 'PHILIPS' }),
    OPENED_LINE,
    `${OPEN}; the field is a word of the asked brand`,
    [gold('sonicare-4100-s05', 'exact')],
  ),
  found(
    'brand-field-the-line-of-the-asked-name',
    'a brand field "ONEBLADE" for the asked "Philips OneBlade"',
    drive('Philips OneBlade 360 Face + Body', {
      brand: 'Philips',
      model: 'OneBlade 360 Face + Body',
      mustHave: [],
    }),
    listing('Philips OneBlade 360 Face/Body Trimmer (QP2834/23)', { brand: 'ONEBLADE' }),
    OPENED_LINE,
    `${OPEN}; the field is a word of the asked name`,
    [gold('oneblade-ca-s04', 'exact')],
  ),
  found(
    'brand-short-name-in-the-title',
    'a title that opens with "WD" for a name that says "Western Digital"',
    drive('Western Digital SN850X 2TB'),
    listing(T.bare),
    OPENED_LINE,
    `${OPEN} (the brand by its short name)`,
    [LIVE, DIAGNOSIS],
  ),
];

export const searchNames: readonly SearchNameCase[] = [
  ...smallest,
  ...live,
  ...shorter,
  ...brandField,
];
