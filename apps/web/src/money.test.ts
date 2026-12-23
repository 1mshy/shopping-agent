import { MINOR_UNIT_CURRENCIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
// The server's own functions, for this test only: what the web reads and shows must be what they mean.
import { minorUnitExponent, moneyToDecimal } from '../../../packages/core/src/money.ts';
import {
  basisPointsToPercent,
  currencyMark,
  exponentOf,
  formatMoney,
  minorToDecimal,
  parseAmount,
  percentToBasisPoints,
} from './money.ts';

describe('exponentOf', () => {
  it('is the one the server stores by, for every currency an amount can have', () => {
    expect(MINOR_UNIT_CURRENCIES.length).toBeGreaterThan(150);
    for (const currency of MINOR_UNIT_CURRENCIES) {
      expect([currency, { ok: true, value: exponentOf(currency) }]).toEqual([
        currency,
        minorUnitExponent(currency),
      ]);
    }
    // Where a browser's Intl has none, ISO 4217 has two or three.
    expect(['EUR', 'JPY', 'KWD', 'HUF', 'IQD'].map(exponentOf)).toEqual([2, 0, 3, 2, 3]);
  });
  it('answers null for what no amount can be in', () => {
    // Gold has no minor unit, the last is no code but a name every object has.
    for (const code of ['unknown', 'huf', '', 'XAU', 'toString']) {
      expect([code, exponentOf(code)]).toEqual([code, null]);
    }
  });
});

describe('an amount in every currency the server stores', () => {
  it('is shown as the decimal the server means, and read back as the same minor units', () => {
    for (const currency of MINOR_UNIT_CURRENCIES) {
      const decimal = moneyToDecimal({ amountMinor: 123_456, currency });
      if (!decimal.ok) throw new Error(currency);
      const shown = formatMoney(123_456, currency, 'en-US');
      expect(shown.slice(currencyMark(currency).length).replaceAll(',', '')).toBe(decimal.value);
      expect(parseAmount(decimal.value, exponentOf(currency) ?? -1), currency).toBe(123_456);
    }
    expect(formatMoney(125_000, 'HUF', 'en-US')).toBe('HUF\u00a01,250.00');
    expect(formatMoney(1_250_000, 'IQD', 'en-US')).toBe('IQD\u00a01,250.000');
  });
});

describe('minorToDecimal', () => {
  it('places the point by string handling', () => {
    expect(minorToDecimal(1999, 2)).toBe('19.99');
    expect(minorToDecimal(5, 2)).toBe('0.05');
    expect(minorToDecimal(1234, 0)).toBe('1234');
    expect(minorToDecimal(-150, 2)).toBe('-1.50');
    expect(minorToDecimal(1, 3)).toBe('0.001');
  });
});

describe('formatMoney', () => {
  it('always names the currency unambiguously, whatever the locale (UI check 2026-12-01 H1)', () => {
    // A bare "$" was US dollars in en-US and Canadian dollars in en-CA.
    for (const locale of ['en-US', 'en-CA', 'en-AU', undefined]) {
      expect(formatMoney(8995, 'USD', locale)).toBe('US$89.95');
      expect(formatMoney(24900, 'CAD', locale)).toBe('CA$249.00');
      expect(formatMoney(24900, 'AUD', locale)).toBe('A$249.00');
    }
    expect(formatMoney(8995, 'USD', 'fr-CA')).toBe('US$89,95');
    expect(formatMoney(1234, 'JPY', 'en-US')).toBe('JP¥1,234');
    expect(formatMoney(1250, 'CHF', 'en-US')).toBe('CHF 12.50');
    expect(formatMoney(1234, 'KWD', 'en-US')).toBe('KWD 1.234');
    expect(formatMoney(12, 'unknown')).toContain('unknown');
  });
  it('gives every currency a mark of its own, and none a bare dollar, yen or krone sign', () => {
    const marks = new Map<string, string>();
    for (const currency of Intl.supportedValuesOf('currency')) {
      const mark = currencyMark(currency);
      expect(['$', '¥', 'kr'], currency).not.toContain(mark);
      expect(marks.get(mark), `${currency} and ${marks.get(mark)}`).toBeUndefined();
      marks.set(mark, currency);
    }
    for (const locale of ['en-US', 'en-CA', 'fr-CA', 'de-DE', 'ja-JP']) {
      for (const currency of ['USD', 'CAD', 'AUD', 'NZD', 'MXN', 'JPY', 'CNY', 'SEK', 'NOK']) {
        expect(formatMoney(100, currency, locale), `${currency} ${locale}`).not.toMatch(
          /^-?(\$|¥|kr)/,
        );
      }
    }
  });
  it('keeps every digit of a large amount, and the sign of a negative one', () => {
    expect(formatMoney(9007199254740991, 'EUR', 'en-US')).toBe('€90,071,992,547,409.91');
    expect(formatMoney(-150, 'USD', 'en-US')).toBe('-US$1.50');
  });
});

describe('parseAmount', () => {
  it('turns text into minor units without floats', () => {
    expect(parseAmount('19.99', 2)).toBe(1999);
    expect(parseAmount('19,9', 2)).toBe(1990);
    expect(parseAmount('19', 2)).toBe(1900);
    expect(parseAmount(' 0.29 ', 2)).toBe(29);
    expect(parseAmount('1234', 0)).toBe(1234);
    expect(parseAmount('1.005', 3)).toBe(1005);
  });
  it('refuses what it cannot read exactly', () => {
    expect(parseAmount('19.999', 2)).toBeNull();
    expect(parseAmount('1.5', 0)).toBeNull();
    expect(parseAmount('1,000.00', 2)).toBeNull();
    expect(parseAmount('-1', 2)).toBeNull();
    expect(parseAmount('1e3', 2)).toBeNull();
    expect(parseAmount('', 2)).toBeNull();
    expect(parseAmount('abc', 2)).toBeNull();
    expect(parseAmount('99999999999999999', 2)).toBeNull();
  });
});

describe('percent and basis points', () => {
  it('converts both ways with integers only', () => {
    expect(basisPointsToPercent(500)).toBe('5');
    expect(basisPointsToPercent(525)).toBe('5.25');
    expect(basisPointsToPercent(550)).toBe('5.5');
    expect(basisPointsToPercent(5)).toBe('0.05');
    expect(percentToBasisPoints('5')).toBe(500);
    expect(percentToBasisPoints('5.25')).toBe(525);
    expect(percentToBasisPoints('5.255')).toBeNull();
  });
});
