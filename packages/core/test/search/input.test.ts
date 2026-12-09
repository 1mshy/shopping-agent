// S§5.6 step 1: the interpret call is skipped only for an exact URL or a barcode alone (review
// round 2 of PR 70: a rule that guesses a name is clear loses what the user typed).
import { describe, expect, it } from 'vitest';
import { normaliseWatchInput, searchInputPath } from '../../src/index.ts';

/** The decision in one line: `interpret`, `url`, `gtin:<14 digits>` or a refusal. */
function decided(raw: string): string {
  const d = searchInputPath(raw);
  if (!d.ok) return `refused:${d.refusal}`;
  if (d.path === 'interpret') return 'interpret';
  const i = d.input;
  return i.kind === 'url' ? 'url' : i.kind === 'gtin' ? `gtin:${i.gtin}` : 'name';
}

describe('searchInputPath', () => {
  it('takes a link down the deterministic path, normalised as watch intake does', () => {
    const raw = 'https://Shop.Example.ca/products/drill?utm_source=x&variant=4';
    const intake = normaliseWatchInput(raw);
    expect(searchInputPath(raw)).toEqual({
      ok: true,
      path: 'deterministic',
      input: { kind: 'url', url: 'https://shop.example.ca/products/drill?variant=4' },
      key: intake.ok ? intake.key : null,
    });
    expect(searchInputPath('  shop.example.com/products/x  ')).toMatchObject({
      path: 'deterministic',
      input: { kind: 'url', url: 'https://shop.example.com/products/x' },
    });
  });

  it('takes a valid barcode alone down the deterministic path, as 14 digits', () => {
    expect(searchInputPath(' 4006381333931 ')).toEqual({
      ok: true,
      path: 'deterministic',
      input: { kind: 'gtin', name: '4006381333931', gtin: '04006381333931' },
      key: 'query:4006381333931',
    });
    for (const [raw, gtin] of [
      ['9780306406157', '09780306406157'],
      ['978-0-306-40615-7', '09780306406157'],
      ['036000291452', '00036000291452'],
      ['0 36000 29145 2', '00036000291452'],
      ['0-36000-29145-2', '00036000291452'],
      ['96385074', '00000096385074'],
      ['00012345600012', '00012345600012'],
    ] as const) {
      expect([raw, decided(raw)]).toEqual([raw, `gtin:${gtin}`]);
    }
  });

  // Every name the two reviews listed: each is interpreted, however clear it looks.
  const names: readonly string[] = [
    // Round 1.
    'iphone 15',
    'ps5 console',
    '2024 calendar',
    'Sony WH-1000XM5',
    'WH-1000XM5',
    'Samsung SM-S928B/DS',
    'Logitech MX Master 3S',
    '036000291453',
    '+1 416 555 0199',
    '4165550199',
    'order 112-1234567-1234567',
    'Order 1234567890',
    '０３６０００２９１４５２',
    'Dell XPS 9530',
    'Canon EOS R50',
    'Bosch GSR 18V-55',
    'Windows 11 Pro',
    'size 10 shoes',
    'USB-C 100W charger',
    'Pixel 8a case',
    'H&M 2024 jeans',
    'coffee 1000g',
    'ikea 2025 catalogue',
    'Lego 75313',
    'ram 32GB DDR5',
    'tv 65 inch 4k 120hz',
    'Galaxy S24 Ultra 512GB',
    'RTX 4090',
    'Intel i7-13700K',
    'B0CHX1W1XY',
    'amazon B0CHX1W1XY',
    'LG OLED65C3PUA',
    'Samsung QN65QN90C',
    'used Sony WH-1000XM5 under 200',
    'Sony WH-1000XM5 or Bose QC45',
    'COVID19 test kit',
    'H264 encoder',
    'usb3 hub',
    `${'x'.repeat(990)} AB12`,
    'javascript:alert(1)',
    '000000000000',
    '00000000',
    'DeWalt DCD793D1',
    'dcd793d1',
    // Round 2.
    'WH-1000XM5 black',
    '2x WH-1000XM5',
    'WH-1000XM5 <200',
    'WH-1000XM5/QC45',
    'WH-1000XM5,QC45',
    'WH-1000XM5 gebrauchte',
    'WH-1000XM5 segunda mano',
    'WH-1000XM5 case',
    'WH-1000XM5 billig',
    'WH-1000XM5 64GB',
    'WH-1000XM5 (used)',
    'WH-1000XM5 Ｕｓｅｄ',
    'WH-1000XM5 except black',
    'WH-1000XM5 C$200',
    'WH-1000XM5 2-pack',
    'ＷＨ－１０００ＸＭ５',
    'Nikon Z6-II',
    'Garmin Fenix-7',
    'DCD793D1 DCD796D2',
  ];
  for (const name of names) {
    it(`interprets ${JSON.stringify(name.length > 40 ? `${name.slice(0, 12)}…` : name)}`, () => {
      expect(decided(name)).toBe('interpret');
    });
  }

  it('keeps the name as intake normalised it, with its intake key', () => {
    expect(searchInputPath('DeWalt  DCD793D1')).toEqual({
      ok: true,
      path: 'interpret',
      name: 'DeWalt DCD793D1',
      key: 'query:dewalt dcd793d1',
    });
  });

  it('refuses what watch intake refuses, with its reason', () => {
    for (const raw of [
      '',
      '   ',
      'a\nb',
      'ftp://shop.example.com/p',
      'https://user:pw@shop.example.com/p',
      'see https://shop.example.com/p',
      `Sony ${'WH1000XM5 '.repeat(1000)}`,
    ]) {
      const intake = normaliseWatchInput(raw);
      expect(intake.ok).toBe(false);
      expect(searchInputPath(raw)).toEqual(intake);
    }
  });
});
