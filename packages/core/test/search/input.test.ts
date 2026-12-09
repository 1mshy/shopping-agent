// S§5.6 step 1: the interpret call is skipped for exact URLs and clear names (S§5.4). A clear name
// is narrow on purpose: a wrongly skipped call loses what the person typed (review round 1, item 5).
import { describe, expect, it } from 'vitest';
import { normaliseWatchInput, searchInputPath } from '../../src/index.ts';

/** The decision in one line: `interpret`, `url`, `gtin:<14 digits>`, `code:<code>` or a refusal. */
function decided(raw: string): string {
  const d = searchInputPath(raw);
  if (!d.ok) return `refused:${d.refusal}`;
  if (d.path === 'interpret') return 'interpret';
  const i = d.input;
  return i.kind === 'url' ? 'url' : i.kind === 'gtin' ? `gtin:${i.gtin}` : `code:${i.code}`;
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

  it('takes a valid barcode down the deterministic path, as 14 digits', () => {
    expect(searchInputPath(' 4006381333931 ')).toEqual({
      ok: true,
      path: 'deterministic',
      input: { kind: 'gtin', name: '4006381333931', gtin: '04006381333931' },
      key: 'query:4006381333931',
    });
  });

  it('takes a short name with one model code down the deterministic path', () => {
    expect(searchInputPath('DeWalt  DCD793D1')).toEqual({
      ok: true,
      path: 'deterministic',
      input: { kind: 'model_name', name: 'DeWalt DCD793D1', code: 'dcd793d1' },
      key: 'query:dewalt dcd793d1',
    });
  });

  // Every input the reviewer listed, with the rule's answer.
  const table: readonly (readonly [string, string])[] = [
    ['iphone 15', 'interpret'],
    ['ps5 console', 'interpret'],
    ['2024 calendar', 'interpret'],
    ['Sony WH-1000XM5', 'code:wh1000xm5'],
    ['WH-1000XM5', 'code:wh1000xm5'],
    ['Samsung SM-S928B/DS', 'code:sms928bds'],
    ['Logitech MX Master 3S', 'interpret'],
    ['9780306406157', 'gtin:09780306406157'],
    ['978-0-306-40615-7', 'gtin:09780306406157'],
    ['036000291452', 'gtin:00036000291452'],
    ['036000291453', 'interpret'],
    ['96385074', 'gtin:00000096385074'],
    ['00012345600012', 'gtin:00012345600012'],
    ['+1 416 555 0199', 'interpret'],
    ['4165550199', 'interpret'],
    ['order 112-1234567-1234567', 'interpret'],
    ['Order 1234567890', 'interpret'],
    ['０３６０００２９１４５２', 'interpret'],
    ['Dell XPS 9530', 'interpret'],
    ['Canon EOS R50', 'interpret'],
    ['Bosch GSR 18V-55', 'code:18v55'],
    ['Windows 11 Pro', 'interpret'],
    ['size 10 shoes', 'interpret'],
    ['USB-C 100W charger', 'interpret'],
    ['Pixel 8a case', 'interpret'],
    ['H&M 2024 jeans', 'interpret'],
    ['coffee 1000g', 'interpret'],
    ['ikea 2025 catalogue', 'interpret'],
    ['Lego 75313', 'interpret'],
    ['ram 32GB DDR5', 'interpret'],
    ['tv 65 inch 4k 120hz', 'interpret'],
    ['Galaxy S24 Ultra 512GB', 'interpret'],
    ['RTX 4090', 'interpret'],
    ['Nvidia RTX 4090', 'interpret'],
    ['Intel i7-13700K', 'code:i713700k'],
    ['M2 MacBook Air', 'interpret'],
    ['AirPods Pro 2', 'interpret'],
    ['Nike Air Max 270', 'interpret'],
    ['Tesla Model 3 floor mats', 'interpret'],
    ['B0CHX1W1XY', 'code:b0chx1w1xy'],
    ['amazon B0CHX1W1XY', 'code:b0chx1w1xy'],
    ['LG OLED65C3PUA', 'code:oled65c3pua'],
    ['Samsung QN65QN90C', 'code:qn65qn90c'],
    ['HDMI 2.1 cable', 'interpret'],
    ['WiFi 6E router', 'interpret'],
    ['1080p webcam', 'interpret'],
    ['iPhone 15 Pro Max 256GB', 'interpret'],
    ['cheap 1TB SSD', 'interpret'],
    ['case for Sony WH-1000XM5', 'interpret'],
    ['Sony WH-1000XM5 replacement ear pads', 'interpret'],
    ['used Sony WH-1000XM5 under 200', 'interpret'],
    ['Sony WH-1000XM5 or Bose QC45', 'interpret'],
    // A word of letters and digits 6 long is a code by the rule, whatever it names.
    ['COVID19 test kit', 'code:covid19'],
    ['H264 encoder', 'interpret'],
    ['mp3 player', 'interpret'],
    ['usb3 hub', 'interpret'],
    ['A4 paper', 'interpret'],
    [`${'x'.repeat(999)} AB12`, 'interpret'],
    ['javascript:alert(1)', 'interpret'],
    ['0 36000 29145 2', 'gtin:00036000291452'],
    ['0-36000-29145-2', 'gtin:00036000291452'],
    ['000000000000', 'interpret'],
    ['00000000', 'interpret'],
    // Beyond the reviewer's list: each word class that sends a name to the interpret call.
    ['Sony WH-1000XM5 WH-1000XM4', 'interpret'],
    ['refurbished WH-1000XM5', 'interpret'],
    ['WH-1000XM5 open box', 'interpret'],
    ['WH-1000XM5 open-box', 'interpret'],
    ['WH-1000XM5 gebraucht', 'interpret'],
    ['WH-1000XM5 reconditionné', 'interpret'],
    ['WH-1000XM5 usato', 'interpret'],
    ['new WH-1000XM5', 'interpret'],
    ['WH-1000XM5 $200', 'interpret'],
    ['WH-1000XM5 200€', 'interpret'],
    ['WH-1000XM5 200cad', 'interpret'],
    ['WH-1000XM5 CAD', 'interpret'],
    ['WH-1000XM5 max', 'interpret'],
    ['WH-1000XM5 below', 'interpret'],
    ['WH-1000XM5 vs XM4', 'interpret'],
    ['WH-1000XM5 with case', 'interpret'],
    ['WH-1000XM5 without case', 'interpret'],
    ['Sony and WH-1000XM5', 'interpret'],
    ['Sony WH-1000XM5 black', 'code:wh1000xm5'],
  ];

  for (const [input, expected] of table) {
    it(`decides ${JSON.stringify(input.length > 40 ? `${input.slice(0, 12)}…` : input)}`, () => {
      expect(decided(input)).toBe(expected);
    });
  }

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
