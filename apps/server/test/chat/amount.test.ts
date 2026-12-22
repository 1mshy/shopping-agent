// R3, the amount guard: an amount counts only when a number the person wrote equals it.
import { describe, expect, it } from 'vitest';
import { amountStated, barcodeStated } from '../../src/chat/amount.ts';

const USD = 2;
const CAD = 2;
const EUR = 2;
const JPY = 0;
const KWD = 3;

describe('amountStated', () => {
  it.each<[string, number, number, boolean]>([
    // The ruling's named cases.
    ['watch it under $900', USD, 90000, true],
    ['tell me when it is below 899.99', USD, 89999, true],
    ['under 1,200', USD, 120000, true],
    ['unter 1.200,50', USD, 120050, true],
    ['under 1.200', USD, 120000, true],
    ['under 1.200', USD, 120, false],
    ['under $1,200', USD, 120000, true],
    ['under $1,200', USD, 120, false],
    ['1.200,50', EUR, 120050, true],
    ['1.5', JPY, 1, false],
    ['1.5', JPY, 2, false],
    ['1.5', JPY, 15, false],
    ['0.5', USD, 50, true],
    ['nine hundred', USD, 90000, false],
    ['tell me when it drops', USD, 85000, false],
    ['under $900', USD, 9000, false],
    ['under $900', USD, 90001, false],
    ['under 30000', JPY, 30000, true],
    ['under 30000', JPY, 3000000, false],
    // Separators.
    ['1 200', USD, 120000, true],
    ['1\u00a0200,50 €', USD, 120050, true],
    ['1\u202f200\u202f300', USD, 120030000, true],
    ["CHF 1'200.50", USD, 120050, true],
    ['CHF 1’200', USD, 120000, true],
    ['1.234.567,89', USD, 123456789, true],
    ['1,234,567.89', USD, 123456789, true],
    ['₹1,23,456', USD, 12345600, true],
    ['899.9', USD, 89990, true],
    ['899,5', USD, 89950, true],
    ['900.', USD, 90000, true],
    ['900,-', USD, 90000, true],
    ['900.00', JPY, 900, false],
    ['900.50', JPY, 900, false],
    ['900.50', JPY, 90050, false],
    ['1.250', KWD, 1250, true],
    ['1.250', KWD, 1250000, true],
    ['899.999', USD, 89999, false],
    ['899.999', USD, 90000, false],
    // Not a grouping: no reading at all.
    ['12,34,5', USD, 1234500, false],
    ['1,200,50', USD, 120050, false],
    ['1.200.50', USD, 120050, false],
    ['1,200.300,50', USD, 120030050, false],
    ['0.200', USD, 20000, false],
    ['1  200', USD, 120000, false],
    ['1\n200', USD, 120000, false],
    ['1200 300', USD, 120030000, false],
    ['1 20', USD, 12000, false],
    ['1 2000', USD, 1200000, false],
    // A part of a number is not the number.
    ['1,200', USD, 20000, false],
    ['1900', USD, 90000, false],
    ['.99', USD, 99, true],
    ['.99', USD, 9900, false],
    ['wait...900', USD, 90000, true],
    // Shortened numbers are not read: their digits are not their value.
    ['under 2k', USD, 200, false],
    ['under 2k', USD, 200000, false],
    ['under 1.2K', USD, 120, false],
    ['1 200k', USD, 120000, false],
    ['900 kr', USD, 90000, true],
    ['900kr', USD, 90000, true],
    // Digits of any script, by value; a fraction or a circled digit is none.
    ['９００円', JPY, 900, true],
    ['٩٠٠', USD, 90000, true],
    ['١٬٢٠٠٫٥٠', USD, 120050, true],
    ['②', USD, 200, false],
    ['2½', USD, 2100, false],
    // Known limits: any number counts, and numbers a space apart are read together too.
    ['the 900 W model', USD, 90000, true],
    ['under 900 USD', CAD, 90000, true],
    ['iphone 15 900 max', USD, 1590000, true],
    ['iphone 15 900 max', USD, 90000, true],
  ])('%j with %i decimals and %i: %s', (message, exponent, amount, expected) => {
    expect(amountStated(amount, exponent, [message])).toBe(expected);
  });

  it('reads every message of the person, an old one about something else included (a known limit)', () => {
    const messages = ['is the 900 any good?', 'show me others', 'watch the second one'];
    expect(amountStated(90000, USD, messages)).toBe(true);
    expect(amountStated(80000, USD, messages)).toBe(false);
  });

  it('never joins numbers across messages', () => {
    expect(amountStated(120000, USD, ['1', '200'])).toBe(false);
  });

  it('refuses with no message, a zero, a negative and an unsafe amount', () => {
    expect(amountStated(90000, USD, [])).toBe(false);
    expect(amountStated(0, USD, ['0'])).toBe(false);
    expect(amountStated(-900, JPY, ['-900'])).toBe(false);
    expect(amountStated(2 ** 53, JPY, [String(2 ** 53)])).toBe(false);
    expect(amountStated(Number.MAX_SAFE_INTEGER, JPY, ['9 007 199 254 740 991'])).toBe(true);
  });

  it('reads a long message in linear time', () => {
    const started = performance.now();
    expect(
      amountStated(1, USD, ['1 '.repeat(100_000), '1,'.repeat(100_000), '9'.repeat(200_000)]),
    ).toBe(false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('barcodeStated', () => {
  it('wants the same digits, spaces and dashes aside', () => {
    expect(barcodeStated('4006381333931', ['code 4 006381-333931 please'])).toBe(true);
    expect(barcodeStated('4006381333931', ['code 400638133393'])).toBe(false);
    expect(barcodeStated('4006381333931', ['a Stabilo pen'])).toBe(false);
  });
});
