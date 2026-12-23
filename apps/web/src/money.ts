// Money on screen (S§2 invariants 1 and 2). Amounts arrive as integer minor units with their
// currency; this module only formats them and turns typed text into minor units by string
// handling. It never converts between currencies, never sums across them, and never multiplies a
// float to get minor units.
import { ISO_MINOR_UNITS } from '@agentic-dasher/shared';

/**
 * How many decimals an amount in minor units has in a currency (EUR 2, JPY 0, KWD 3): the ISO 4217
 * table the server reads and stores amounts by, never the browser's Intl, which has none for HUF and
 * 15 others where the table has two or three. Null for what no amount can be in.
 */
export function exponentOf(currency: string): number | null {
  return Object.hasOwn(ISO_MINOR_UNITS, currency)
    ? ISO_MINOR_UNITS[currency as keyof typeof ISO_MINOR_UNITS]
    : null;
}

/** Integer minor units as an exact decimal string: 1999 with exponent 2 is "19.99". */
export function minorToDecimal(amountMinor: number, exponent: number): string {
  const negative = amountMinor < 0;
  const digits = String(Math.abs(Math.trunc(amountMinor)));
  if (exponent === 0) return (negative ? '-' : '') + digits;
  const padded = digits.padStart(exponent + 1, '0');
  const whole = padded.slice(0, padded.length - exponent);
  const fraction = padded.slice(padded.length - exponent);
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

/**
 * The marks that name a currency on screen without doubt, whatever the browser's locale: a symbol
 * that only this currency uses (`US$`, `CA$`, `€`). Every other currency is shown by its ISO code
 * (`CHF 12.50`). A plain `$`, `¥` or `kr` is never shown: in one locale it is the local dollar, in
 * another the US one. Fixed here rather than taken from Intl, whose symbols follow the locale.
 */
export const CURRENCY_MARKS: Readonly<Record<string, string>> = {
  AUD: 'A$',
  BRL: 'R$',
  CAD: 'CA$',
  CNY: 'CN¥',
  EUR: '€',
  GBP: '£',
  HKD: 'HK$',
  ILS: '₪',
  INR: '₹',
  JPY: 'JP¥',
  KRW: '₩',
  MXN: 'MX$',
  NZD: 'NZ$',
  PHP: '₱',
  TWD: 'NT$',
  USD: 'US$',
  VND: '₫',
};

/** How an amount's currency is named: its own mark, or its ISO code followed by a space. */
export function currencyMark(currency: string): string {
  return CURRENCY_MARKS[currency] ?? `${currency} `;
}

/**
 * Format an amount with its currency for display: the currency's mark (`CURRENCY_MARKS`, else its
 * ISO code), then the amount with the locale's digit grouping and decimal sign. The currency is
 * named the same way in every locale (S§2.2: every amount names its currency). The decimal string
 * goes to Intl as a string, so no float rounding happens on the way. An unusable currency still
 * shows the code beside the minor units, never a bare number.
 */
export function formatMoney(
  amountMinor: number,
  currency: string,
  locale: string | undefined = undefined,
): string {
  const exponent = exponentOf(currency);
  if (exponent === null) return `${amountMinor} (minor units, ${currency})`;
  const decimal = minorToDecimal(Math.abs(amountMinor), exponent);
  const sign = amountMinor < 0 ? '-' : '';
  let digits: string;
  try {
    digits = new Intl.NumberFormat(locale, {
      minimumFractionDigits: exponent,
      maximumFractionDigits: exponent,
    }).format(decimal as Intl.StringNumericLiteral);
  } catch {
    digits = decimal;
  }
  return `${sign}${currencyMark(currency)}${digits}`;
}

/**
 * Typed text to integer minor units: digits, optionally one decimal separator ('.' or ',') and at
 * most `exponent` fraction digits. No grouping separators, no sign, no exponent notation. Returns
 * null for anything that cannot be read exactly (the caller refuses it).
 */
export function parseAmount(text: string, exponent: number): number | null {
  const s = text.trim();
  const match = /^(\d+)(?:[.,](\d*))?$/.exec(s);
  if (match === null) return null;
  const whole = match[1] ?? '';
  const fraction = match[2] ?? '';
  if (fraction.length > exponent) return null;
  const digits = (whole + fraction.padEnd(exponent, '0')).replace(/^0+(?=\d)/, '');
  const value = Number(digits);
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

/** Basis points to a percent string: 500 is "5", 525 is "5.25". Integer arithmetic only. */
export function basisPointsToPercent(bp: number): string {
  const whole = Math.trunc(bp / 100);
  const rest = Math.abs(bp % 100);
  if (rest === 0) return String(whole);
  return `${whole}.${String(rest).padStart(2, '0').replace(/0$/, '')}`;
}

/** A percent string with at most two decimals to basis points; null when it cannot be read. */
export function percentToBasisPoints(text: string): number | null {
  return parseAmount(text, 2);
}
