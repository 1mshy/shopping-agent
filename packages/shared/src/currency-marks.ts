// How an amount's currency is named wherever this app shows one: on the web pages and in the alerts
// the server writes (S§2.2: every amount names its currency; S§5.11, S§5.12).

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

/** How an amount's currency is named: its own mark, or its ISO code and a no-break space. */
export function currencyMark(currency: string): string {
  return CURRENCY_MARKS[currency] ?? `${currency}\u00a0`;
}
