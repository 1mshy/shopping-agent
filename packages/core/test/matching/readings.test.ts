// The strict and the lenient reading (S§5.4, P2-M1). A lenient reading never makes a listing exact:
// it may take an exact back, for every caller, and open a rejection as `unknown`, for the search.
// Names and titles are invented where the shape allows it, else the ones the review of PR 97 named.
import { describe, expect, it } from 'vitest';
import { brandFieldMatches } from '../../src/matching/identifiers.ts';
import { decideMatch, matchListing } from '../../src/matching/match.ts';
import type { MatchAsked, MatchListing } from '../../src/matching/types.ts';
import { type Checked, checkReadings, generatedPairs, joinedCodes } from './readings.ts';

function ask(name: string, more: Partial<MatchAsked> = {}): MatchAsked {
  return {
    name,
    brand: null,
    model: null,
    mpn: null,
    gtin: null,
    mustHave: [],
    packQuantity: null,
    ...more,
  };
}

function item(title: string, more: Partial<Omit<MatchListing, 'title'>> = {}): MatchListing {
  return { title, brand: null, mpn: null, gtin: null, variant: {}, url: null, ...more };
}

describe('the properties over generated pairs', () => {
  it('hold for every pair, and every family is reached', { timeout: 120_000 }, () => {
    const pairs = [...generatedPairs(), ...joinedCodes()];
    const broken: string[] = [];
    const tally = new Map<string, { pairs: number; opened: number; takenBack: number }>();
    for (const { family, input } of pairs) {
      const c = checkReadings(input);
      if (c.broken.length > 0) broken.push(`${c.broken.join(' ')} ${JSON.stringify(input)}`);
      const t = tally.get(family) ?? { pairs: 0, opened: 0, takenBack: 0 };
      t.pairs += 1;
      if (c.opened) t.opened += 1;
      if (c.takenBack) t.takenBack += 1;
      tally.set(family, t);
    }
    expect(broken.slice(0, 10)).toEqual([]);
    expect(pairs.length).toBeGreaterThan(40_000);
    // Not vacuous: the lenient reading says exact where main rejects, in every family.
    for (const [family, t] of tally) expect(t.opened, family).toBeGreaterThan(0);
    for (const family of ['drives', 'identifiers', 'joined codes']) {
      expect(tally.get(family)?.takenBack, family).toBeGreaterThan(0);
    }
  });
});

/** `opened`: main rejects, the search gets `lenient_only`. Else the one relation every caller gets. */
type Row = readonly [string, MatchAsked, MatchListing, 'opened' | Checked['main']['relation']];

function table(rows: readonly Row[]): void {
  it.each(rows)('%s', (_, asked, listing, expected) => {
    const c = checkReadings({ asked, listing });
    expect(c.broken).toEqual([]);
    if (expected === 'opened') {
      expect(c.search).toEqual({
        relation: 'unknown',
        differingAttrs: [],
        decidedBy: 'rules',
        rule: 'lenient_only',
      });
      expect(['other_model', 'other_line']).toContain(c.plain.relation);
    } else {
      expect([c.plain.relation, c.search.relation]).toEqual([expected, expected]);
    }
  });
}

describe('what only the lenient reading takes for the product is opened for the search', () => {
  const named = (name: string) => ask(name, { brand: 'Acme', model: 'ZX4400' });
  table([
    [
      'a category word before a part number',
      named('Acme ZX4400 Blender'),
      item('Acme ZX4400 Blender KJB220'),
      'opened',
    ],
    [
      'a category word before a generation',
      named('Acme ZX4400 Blender'),
      item('Blender 4.0 Acme ZX4400'),
      'opened',
    ],
    [
      'the brand before a part number',
      named('Acme ZX4400'),
      item('Acme KJB220 Blender ZX4400'),
      'opened',
    ],
    ['a part number after the model', named('Acme ZX4400'), item('Acme ZX4400 KJB220'), 'opened'],
    [
      'a code of four characters is long enough',
      ask('Acme Q550 Blender'),
      item('Blender 4.0 Acme Q550'),
      'opened',
    ],
    ['"M.2" after the model', ask('Acme NV90 SSD'), item('Acme NV90 M.2 SSD'), 'opened'],
    [
      'a brand field that is a word of the asked brand',
      ask('Nexo Audio Strato 700', { brand: 'Nexo Audio' }),
      item('Nexo Strato 700 Headphones', { brand: 'AUDIO' }),
      'opened',
    ],
    [
      'a brand field that is a word of the asked name',
      ask('Nexo Strato 700', { brand: 'Nexo' }),
      item('Nexo Strato 700 Headphones', { brand: 'Strato' }),
      'opened',
    ],
    [
      'a brand field with a short name',
      ask('Western Digital SN850X', { brand: 'Western Digital' }),
      item('Western Digital SN850X', { brand: 'WD' }),
      'opened',
    ],
    [
      'a title that opens with a short name',
      ask('Western Digital SN850X', { brand: 'Western Digital' }),
      item('WD SN850X'),
      'opened',
    ],
  ]);
});

describe('each part of the lenient reading, where it decides', () => {
  const nv = (name: string, more: Partial<MatchAsked> = {}) =>
    ask(name, { brand: 'Acme', ...more });
  table([
    [
      '"M.2" in the asked name is not asked of the listing',
      nv('Acme NV9000 M.2 SSD'),
      item('Acme NV9000 SSD 4.0'),
      'opened',
    ],
    [
      '"M.2" in the asked model is not either',
      nv('Acme NV9000 SSD', { model: 'NV9000 M.2' }),
      item('Acme NV9000 SSD 4.0'),
      'opened',
    ],
    [
      '"M.2" after "with" is no model',
      nv('Acme NV9000 SSD'),
      item('Acme NV9000 SSD with NV9000 M.2'),
      'opened',
    ],
    [
      'a title that opens with "M.2" names no other brand',
      nv('Acme NV9000 SSD'),
      item('M.2 NVMe SSD 4.0 NV9000'),
      'opened',
    ],
    [
      'the full name of a brand asked by its short one',
      ask('WD SN850X', { brand: 'WD' }),
      item('Western Digital SN850X'),
      'opened',
    ],
    [
      'two asked codes, one of them longer in the title, are not stated in full',
      nv('Acme ZX4400 QP220 Blender'),
      item('QP220T Acme ZX4400 Blender 3'),
      'other_model',
    ],
    [
      'a longer code under a field of asked words is not opened',
      ask('Nexo Audio ZX440 Mixer', { brand: 'Nexo Audio' }),
      item('ZX440T Audio Mixer', { brand: 'Audio' }),
      'other_line',
    ],
    [
      'nor one for an asked "M.2" that clashes with the part number',
      nv('Acme NV900 M.2 SSD'),
      item('NV900T SSD Acme', { mpn: 'MZ-V9P2' }),
      'other_model',
    ],
  ]);
});

describe('no part of the lenient reading reaches the strict one', () => {
  table([
    [
      'the short name of a brand inferred from the name',
      ask('WD SN850X'),
      item('SN850X SSD', { brand: 'Western Digital' }),
      'opened',
    ],
    [
      'the short name in a clause that ends in a part noun',
      ask('Western Digital SN850X', { brand: 'Western Digital' }),
      item('WD Cable'),
      'other_line',
    ],
    [
      '"M.2" as a sibling code in a clause that ends in a part noun',
      ask('Acme MX500', { brand: 'Acme' }),
      item('M.2 Adapter'),
      'accessory_or_part',
    ],
    [
      '"M.2" as the second product behind a plus',
      ask('Acme ZX4400', { brand: 'Acme' }),
      item('Acme ZX4400 + M.2'),
      'bundle',
    ],
  ]);
});

describe('what the lenient reading rejects too stays rejected', () => {
  const named = (name: string) => ask(name, { brand: 'Acme', model: 'ZX4400' });
  const strato = ask('Nexo Strato Pro Black 700', { brand: 'Nexo Audio', model: 'Strato Pro 700' });
  const headphones = 'Nexo Strato Pro 700 Headphones';
  table([
    [
      'a part number after an asked qualifier',
      ask('Acme ZX4400 Max'),
      item('Acme ZX4400 Max KJB220'),
      'other_model',
    ],
    ['a short code after the model', named('Acme ZX4400'), item('Acme ZX4400 V2'), 'other_model'],
    ['five characters', named('Acme ZX4400'), item('Acme ZX4400 KJB22'), 'other_model'],
    ['a code of the same letter', named('Acme ZX4400'), item('Acme ZX4400 ZY9900'), 'other_model'],
    ['a code led by a digit', named('Acme ZX4400'), item('Acme ZX4400 90KJB2'), 'other_model'],
    ['a number after the model', named('Acme ZX4400'), item('Acme ZX4400 2'), 'other_model'],
    [
      'a number after an asked qualifier',
      ask('Acme ZX4400 Max'),
      item('Acme ZX4400 Max 2 Blender'),
      'other_model',
    ],
    [
      'a category word when the code is not stated in full',
      named('Acme ZX4400 Blender'),
      item('Acme Blender 9000'),
      'other_model',
    ],
    [
      'a code of three characters is too short to count',
      ask('Acme Q55 Blender'),
      item('Acme Q55 Blender 3'),
      'other_model',
    ],
    [
      'with two asked codes, one stated',
      ask('Acme ZX4400 QP2200 Blender'),
      item('Acme ZX4400 Blender 3'),
      'other_model',
    ],
    [
      'with two asked codes, one stated beside a part number',
      ask('Acme ZX4400 QP2200 Blender'),
      item('Acme ZX4400 KJB220 Blender'),
      'other_model',
    ],
    ['"M2" without the point', ask('Acme Book M4'), item('Acme Book M2'), 'other_model'],
    [
      'a field with a word not asked',
      strato,
      item(headphones, { brand: 'Strato Labs' }),
      'other_line',
    ],
    ['a field that is a colour', strato, item(headphones, { brand: 'Black' }), 'other_line'],
    ['a field that is a qualifier', strato, item(headphones, { brand: 'Pro' }), 'other_line'],
    ['a field that is a number', strato, item(headphones, { brand: '700' }), 'other_line'],
    [
      'a field that names what the asked thing is for',
      ask('Zentro Sleeve for Nexo Strato 700', { brand: 'Zentro' }),
      item('Sleeve for Nexo Strato 700', { brand: 'Nexo' }),
      'other_line',
    ],
    [
      'a title that opens with another brand',
      strato,
      item('Zentro Strato Pro 700', { brand: 'Strato' }),
      'other_line',
    ],
  ]);
});

describe('the shapes the review of PR 97 found wrong are never exact (H1 to H6)', () => {
  const wd = (name: string, model: string) => ask(name, { brand: 'Western Digital', model });
  table([
    [
      'H1 another line under the short name in the field',
      wd('Western Digital Red 4TB', 'Red'),
      item('WD Blue 4TB', { brand: 'WD' }),
      'opened',
    ],
    [
      'H1 a product whose name starts like the short name',
      wd('Western Digital', 'Western Digital'),
      item('WD-40 Multi-Use Product 8oz'),
      'unknown',
    ],
    [
      'H2 the chip maker in the field',
      ask('MSI NVIDIA GeForce RTX 4070', { brand: 'MSI', model: 'GeForce RTX 4070' }),
      item('NVIDIA GeForce RTX 4070', { brand: 'NVIDIA' }),
      'opened',
    ],
    [
      'H2 the maker of the phone in the field',
      ask('Spigen Google Pixel 8 Case', { brand: 'Spigen', model: 'Google Pixel 8 Case' }),
      item('Google Pixel 8 Case', { brand: 'Google' }),
      'opened',
    ],
    [
      'H4 two products of one brand',
      ask('Sony WH-1000XM5', { brand: 'Sony', model: 'WH-1000XM5' }),
      item('Sony WH-1000XM5 and Sony WF-1000XM5'),
      'opened',
    ],
    [
      'H5 the M.2 drive for the SATA one',
      ask('Crucial MX500 1TB 2.5" SATA SSD', { brand: 'Crucial', model: 'MX500' }),
      item('Crucial MX500 M.2 1TB SSD'),
      'opened',
    ],
    [
      'H5 the SATA drive for the M.2 one',
      ask('Crucial MX500 M.2 1TB SSD', { brand: 'Crucial', model: 'MX500' }),
      item('Crucial MX500 1TB 2.5" SATA SSD'),
      'unknown',
    ],
    [
      'H6 a spare part under its own number',
      ask('Breville BES870XL', { brand: 'Breville', model: 'BES870XL' }),
      item('Breville BES870XL SP0001473 Drip Tray'),
      'opened',
    ],
    [
      'H6 another capacity that only the part number states',
      wd('WD_BLACK SN850X 2 TB', 'SN850X'),
      item('WD_BLACK SN850X WDS100T2X0E'),
      'opened',
    ],
  ]);

  it.each(['IP67', 'WiFi6E', 'DDR5', 'IPX7', 'HDR10', 'USB3'])(
    'H3 a specification counts as the model code only to open: %s',
    (spec) => {
      const c = checkReadings({
        asked: ask(`JBL Flip ${spec}`, { brand: 'JBL', model: 'Flip' }),
        listing: item(`JBL Flip 5 ${spec}`),
      });
      expect(c.broken).toEqual([]);
      expect([c.main.relation, c.plain.relation]).toEqual(['other_model', 'other_model']);
      expect(c.search.rule).toBe('lenient_only');
    },
  );
});

describe('an exact that is taken back, for every caller', () => {
  const asked = ask('Acme ZX440T', { brand: 'Acme', mpn: 'QQ-7710-A' });
  const wd = (name: string) => ask(name, { brand: 'Western Digital', model: 'SN850' });
  table([
    [
      'a code shorter than the asked one',
      ask('Acme ZX440T'),
      item('Blender Acme, ZX440'),
      'unknown',
    ],
    [
      'also beside a sibling code',
      ask('Acme ZX440T'),
      item('Blender Acme, ZX440, ZX440P'),
      'unknown',
    ],
    ['a longer code beside "M.2"', ask('Acme NV900'), item('Acme SSD M.2, NV900T'), 'unknown'],
    [
      'a longer code with "M.2" in the asked name',
      ask('Acme NV900 M.2 SSD'),
      item('SSD Acme, NV900T M.2'),
      'unknown',
    ],
    [
      'a longer code of a brand given by its short name alone',
      wd('WD_BLACK SN850 2 TB'),
      item('WD_BLACK 2TB SN850X'),
      'unknown',
    ],
    [
      'not when the title states the full code too',
      ask('Acme ZX440T'),
      item('Blender Acme, ZX440, ZX440T'),
      'exact',
    ],
    [
      'not when the page gives the full code as its part number',
      ask('Acme ZX440T'),
      item('Blender Acme, ZX440', { mpn: 'RM-ZX440T' }),
      'exact',
    ],
    [
      'not a stated difference, which stays a variant',
      ask('Acme ZX440T 2TB'),
      item('Drive Acme, ZX440 1TB'),
      'variant',
    ],
    [
      'open: a longer code confirms with the brand written out',
      wd('Western Digital SN850 2TB'),
      item('Western Digital 2TB SN850X'),
      'exact',
    ],
    ['open: and with no brand in the title', ask('Acme ZX440'), item('ZX440T Blender'), 'exact'],
    [
      'a brand field of one character says nothing',
      ask('Acme ZX440'),
      item('Acme ZX440', { brand: 'N' }),
      'exact',
    ],
  ]);

  it('names its rule', () => {
    const rule = (a: MatchAsked, title: string) =>
      decideMatch({ asked: a, listing: item(title) }).rule;
    expect(rule(asked, 'Blender Acme, ZX440')).toBe('code_shorter');
    expect(rule(wd('WD_BLACK SN850 2 TB'), 'WD_BLACK 2TB SN850X')).toBe('loosely_named');
  });

  it('an equal part number confirms all the same', () => {
    const listing = item('Blender Acme, ZX440', { brand: 'Acme', mpn: 'QQ-7710-A' });
    expect(decideMatch({ asked, listing })).toMatchObject({
      relation: 'exact',
      decidedBy: 'identifier',
    });
  });
});

describe('identifiers and an opened rejection', () => {
  const listing = item('WD_BLACK SN850X', { brand: 'WD', mpn: 'WDS200T2X0E' });
  const drive = ask('Western Digital SN850X', { brand: 'Western Digital', model: 'SN850X' });

  it('an equal part number the strict reading does not count does not confirm', () => {
    const input = { asked: { ...drive, mpn: 'WDS200T2X0E' }, listing };
    expect(checkReadings(input).main.relation).toBe('other_line');
    expect(decideMatch(input).relation).toBe('other_line');
    expect(decideMatch(input, { openRejections: true })).toMatchObject({
      relation: 'unknown',
      rule: 'lenient_only',
    });
  });

  it('an equal barcode against a strict rejection stays what the strict reading makes of it', () => {
    const gtin = '04006381333931';
    const input = { asked: { ...drive, gtin }, listing: { ...listing, gtin } };
    for (const options of [{}, { openRejections: true }]) {
      expect(decideMatch(input, options)).toMatchObject({
        relation: 'unknown',
        rule: 'gtin_vs_other_brand',
      });
    }
  });
});

describe('the option', () => {
  const input = { asked: ask('Acme NV90 SSD'), listing: item('Acme NV90 M.2 SSD') };

  it('is off unless asked for', () => {
    expect(decideMatch(input).relation).toBe('other_model');
    expect(decideMatch(input, { openRejections: false }).relation).toBe('other_model');
    expect(matchListing(input).relation).toBe('other_model');
  });

  it('reaches matchListing', () => {
    expect(matchListing(input, { openRejections: true })).toEqual({
      relation: 'unknown',
      differingAttrs: [],
    });
  });
});

describe('short names of a brand', () => {
  it.each([
    ['Western Digital', 'WD'],
    ['Western Digital', 'WD_BLACK'],
    ['Western Digital', 'WD BLACK - US'],
    ['WD', 'Western Digital'],
    ['WD_BLACK', 'WD'],
  ])('%s and the field %s are one brand to the lenient reading only', (brand, field) => {
    expect(brandFieldMatches(brand, field, 'lenient')).toBe(true);
    expect(brandFieldMatches(brand, field)).toBe(false);
  });

  it('a brand that ends like a store tag is itself', () => {
    expect(brandFieldMatches('Zentro US', 'Zentro US')).toBe(true);
  });

  it.each(['SanDisk', 'Western Digital Technologies'])('%s is neither’s', (field) => {
    expect(brandFieldMatches('Western Digital', field, 'lenient')).toBe(false);
  });
});
