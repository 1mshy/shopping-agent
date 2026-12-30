// Three forms only the lenient reading takes for the asked product (S§5.4, P2-V4): the printer alone
// where a shop also sells its Combo, a brand field that goes on after the asked brand, and a code
// written together. Over made-up listings: no caller but the search gets another verdict than from the
// matcher before (main-t12.5/), the search gets no new `exact`, and what it opens is only the form.
import { describe, expect, it } from 'vitest';
import { writtenApart } from '../../src/matching/apart.ts';
import { decideMatch, MATCHER_VERSION } from '../../src/matching/match.ts';
import type { MatchAsked, MatchInput, MatchListing } from '../../src/matching/types.ts';
import { decideMatch as before, MATCHER_VERSION as VERSION_BEFORE } from './main-t12.5/match.ts';

const SEARCH = { openRejections: true };
const ask = (name: string, brand: string | null, model: string | null): MatchAsked => ({
  name,
  brand,
  model,
  mpn: null,
  gtin: null,
  mustHave: [],
  packQuantity: null,
});
const item = (title: string, more: Partial<MatchListing> = {}): MatchListing => ({
  title,
  brand: null,
  mpn: null,
  gtin: null,
  variant: {},
  url: null,
  ...more,
});

/** Whether the search opens the pair; every other caller and every other verdict is as before. */
function opens(input: MatchInput): boolean {
  expect(decideMatch(input)).toEqual(before(input));
  const then = before(input, SEARCH);
  const now = decideMatch(input, SEARCH);
  if (JSON.stringify(now) === JSON.stringify(then)) return false;
  expect(['other_model', 'other_line', 'variant']).toContain(then.relation);
  expect(now).toEqual({
    relation: 'unknown',
    differingAttrs: [],
    decidedBy: 'rules',
    rule: 'lenient_only',
  });
  return true;
}

it('has a version of its own, so no verdict of the older rules is reused', () => {
  expect(MATCHER_VERSION).not.toBe(VERSION_BEFORE);
});

describe('the printer alone, where its Combo is sold too', () => {
  const printers = [
    ['Bambu Lab', 'A1 mini'],
    ['Bambu Lab', 'P1S'],
    ['Anycubic', 'Kobra 3'],
    ['Acme', 'Strato'],
  ] as const;
  const NAMES = ['Version', 'Combo', 'Base Package or Combo Printer', 'With AMS Combo'];

  it('is opened when the option says the printer, and never when it says more', () => {
    let opened = 0;
    for (const [brand, m] of printers) {
      const titles = {
        plain: [`${brand} ${m} 3D Printer`],
        both: [`${brand} ${m} 3D Printer and ${m} Combo`, `${brand} ${m} & ${m} Combo`],
        combo: [
          `${brand} ${m} Combo`,
          `${brand} ${m} and AMS Combo`,
          `${brand} ${m} 3D Printer, ${m} Combo`,
          `${brand} ${m} Combo and Filament`,
        ],
      };
      const plain = [m, `${m} Base Package`, `${m} 3D Printer`, `${brand} ${m}`];
      const more = [
        `${m} Combo`,
        `${m} with AMS`,
        `${m} AMS lite`,
        `${m} and Filament`,
        `${m} Starter Kit`,
        `${m} Max`,
        'Base Package',
        'Yes',
        'No',
      ];
      for (const [kind, list] of Object.entries(titles)) {
        for (const title of list) {
          for (const name of NAMES) {
            for (const value of [...plain, ...more]) {
              const got = opens({
                asked: ask(`${brand} ${m}`, brand, m),
                listing: item(title, { variant: { [name]: value, Color: 'Grey' } }),
              });
              const comboNamed = kind === 'both' || (kind === 'plain' && name !== 'Version');
              expect(got, `${title} | ${name}: ${value}`).toBe(comboNamed && plain.includes(value));
              if (got) opened += 1;
            }
          }
        }
      }
    }
    expect(opened).toBeGreaterThan(100);
  });

  const mini = ask('Bambu Lab A1 mini', 'Bambu Lab', 'A1 mini');
  it.each([
    ['another option says Combo', { Version: 'A1 mini', Extra: 'Combo' }],
    ['the option about the Combo says something else', { Version: 'A1 mini', Combo: 'Yes' }],
    ['only the family is named', { 'Base or Combo': 'A1' }],
  ])('is not opened when %s', (_, variant) => {
    const title = 'Bambu Lab A1 mini 3D Printer and A1 mini Combo';
    expect(opens({ asked: mini, listing: item(title, { variant }) })).toBe(false);
  });

  it('an asked Combo is read as before', () => {
    const asked = ask('Bambu Lab P1S Combo', 'Bambu Lab', 'P1S Combo');
    for (const title of ['Bambu Lab P1S 3D Printer and P1S Combo', 'Bambu Lab P1S 3D Printer']) {
      for (const variant of [{ Version: 'P1S' }, { Combo: 'P1S' }] as Record<string, string>[]) {
        expect(opens({ asked, listing: item(title, { variant }) })).toBe(false);
      }
    }
  });
});

describe('a brand field that goes on after the asked brand', () => {
  const asked = ask('Acme Prime Blender 500', 'Acme', 'Prime Blender 500');
  const title = 'Acme Prime Blender 500';
  it.each(['Acme SOLIX', 'ACME Professional', 'Acme Home Appliances'])(
    '"%s" is opened',
    (brand) => {
      expect(opens({ asked, listing: item(title, { brand }) })).toBe(true);
    },
  );

  it.each([
    ['one word', 'Acmestore'],
    ['one word with a dash', 'Acme-Pro'],
    ['another word first', 'Super Acme'],
    ['made for it', 'Acme Compatible'],
    ['made for it, in German', 'Acme Ersatzteile'],
    ['made for it, by another word', 'Acme Alternative'],
    ['two makers', 'Acme & Friends'],
    ['two names', 'Acme / Unbranded'],
    ['a number', 'Acme 1'],
    ['another brand', 'Nexo'],
  ])('%s is not: "%s"', (_, brand) => {
    expect(opens({ asked, listing: item(title, { brand }) })).toBe(false);
  });

  // The judge leaves a condition to code, and code reads none in the brand field (review of PR 207).
  it.each([
    ...['Renewed', 'Remanufactured', 'Refurbished', 'Reconditioned', 'Rebuilt', 'Recycled'],
    ...['Refilled', 'Recertified', 'Used', 'Pre-Owned', 'Open Box', 'Like New', 'Demo Unit'],
    ...['wiederaufbereitet', 'Generalüberholte', 'gebrauchte', 'Vorführgerät', 'B-Ware'],
    ...['Reconditionné', 'remis à neuf', 'usagé'],
  ])('that states a condition is not: "Acme %s"', (condition) => {
    expect(opens({ asked, listing: item(title, { brand: `Acme ${condition}` }) })).toBe(false);
  });

  it.each([
    ['names what the field adds', 'Acme SOLIX Prime Blender 500'],
    ['does not name the brand', 'Prime Blender 500'],
    ['names another model', 'Acme Prime Blender 700'],
    ['names a part', 'Acme Prime Blender 500 Lid'],
  ])('is not opened when the title %s', (_, other) => {
    expect(opens({ asked, listing: item(other, { brand: 'Acme SOLIX' }) })).toBe(false);
  });

  it('is opened when the asked name holds what the field adds, title or not', () => {
    const solix = ask('Acme SOLIX Prime Blender 500', 'Acme', 'Prime Blender 500');
    const listing = item('Acme SOLIX Prime Blender 500', { brand: 'Acme SOLIX Home' });
    expect(opens({ asked: solix, listing })).toBe(true);
  });

  it('a brand guessed from the name is not enough', () => {
    const listing = item(title, { brand: 'Acme SOLIX' });
    expect(opens({ asked: ask('Acme Prime Blender 500', null, null), listing })).toBe(false);
  });
});

describe('a code written together', () => {
  const codes = [
    ['Bosch', 'GSR', '18V-65', ['18V-55', '18V-65FC', '18V-65-25', '18V-650', '18V-65+']],
    ['Sennheiser', 'HD', '600', ['650', '6000', '600S', '600-2', '60']],
    ['Sony', 'WH', '1000XM5', ['1000XM4', '1000XM5S', '100XM5']],
  ] as const;

  it('is opened only where the same title with the code apart is the product', () => {
    let opened = 0;
    for (const [brand, word, code, others] of codes) {
      const asked = ask(`${brand} ${word} ${code}`, brand, `${word} ${code}`);
      for (const c of [code, ...others]) {
        for (const shape of [
          (x: string) => `${brand} ${x}`,
          (x: string) => `${brand} ${x} Professional`,
          (x: string) => `${brand} (${x})`,
          (x: string) => `${brand} ${x} Case`,
          (x: string) => `${x} Battery`,
          (x: string) => `Battery for ${brand} ${x}`,
          (x: string) => `${brand} ${x} + Speaker`,
        ]) {
          const apart = before({ asked, listing: item(shape(`${word} ${c}`)) }, SEARCH);
          for (const joined of [`${word}${c}`, `${word}-${c}`, `${word}–${c}`]) {
            const listing = item(shape(joined), { variant: { Size: joined } });
            if (!opens({ asked, listing })) continue;
            opened += 1;
            expect(c, shape(joined)).toBe(code);
            expect(apart.relation, shape(joined)).toBe('exact');
          }
        }
      }
    }
    expect(opened).toBeGreaterThanOrEqual(9);
  });

  it.each([
    ['DeWalt', 'DCD 791D2', 'Cordless Drill DeWalt, DCD-791 Bare Tool (body of the DCD791D2)'],
    ['Breville', 'BES 870XL', 'Espresso Machine Breville, BES-870 (newer than BES870XL)'],
  ])(
    '%s %s, joined beside the shorter code the title sells, confirms nothing',
    (brand, model, title) => {
      const input = { asked: ask(`${brand} ${model}`, brand, model), listing: item(title) };
      expect(opens(input)).toBe(false);
      for (const options of [{}, SEARCH]) {
        expect(decideMatch(input, options)).toMatchObject({
          relation: 'unknown',
          rule: 'code_shorter',
        });
      }
    },
  );

  const apart = (name: string, title: string) => writtenApart(ask(name, null, null), item(title));
  it.each([
    ['the whole code', 'Bosch GSR 18V-65', 'Bosch GSR18V-65, new', 'Bosch gsr 18v-65, new'],
    ['without its own dash', 'Bosch GSR 18V-65', 'Bosch GSR18V65', 'Bosch gsr 18v-65'],
    ['another dash place', 'Acme AB 12-34', 'Acme AB1-234', null],
    ['the end of a longer code', 'Sennheiser HD 600', 'Dekoni EPZ-HD600', null],
    ['the start of a longer code', 'Sennheiser HD 600', 'Sennheiser HD600.2', null],
    ['a grade behind it', 'Acme AB 400', 'Acme AB400+', null],
    ['a short number', 'Apple AirPods Pro 2', 'Apple AirPods Pro2', null],
    ['one letter', 'Acme X 100', 'Acme X100', null],
    ['a quantity', 'Bosch GSR 18V', 'Bosch GSR18V', null],
    ['a category word', 'Acme Type 100', 'Acme Type100', null],
    ['a code that begins with a letter', 'Acme Pro K100', 'Acme ProK100', null],
  ])('%s: "%s", "%s"', (_, name, title, written) => {
    expect(apart(name, title).title).toBe(written ?? title);
  });

  it('is written apart in the options’ values and not in their names', () => {
    const listing = item('x', { variant: { HD600: 'HD600 black' } });
    expect(writtenApart(ask('Sennheiser HD 600', null, null), listing).variant).toEqual({
      HD600: 'hd 600 black',
    });
  });

  it('is found in the asked model too', () => {
    const asked = ask('Sennheiser headphones', 'Sennheiser', 'HD 600');
    expect(writtenApart(asked, item('Sennheiser HD600')).title).toBe('Sennheiser hd 600');
  });
});
