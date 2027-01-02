// Query parameters that only track a visit and never select a product or a variant: the one list
// intake uses (a pasted link's other parameters are stored as variant options, S§5.2, S§5.8).
// Every parameter the listing fingerprint's clean URL drops (fingerprint.ts) is in it; that older
// list stays as it is, because stored verdict keys are computed from it.

const NAMES: ReadonlySet<string> = new Set([
  // Ad and campaign click ids.
  'gclid',
  'gclsrc',
  'gbraid',
  'wbraid',
  'gad_source',
  'dclid',
  'fbclid',
  'msclkid',
  'ttclid',
  'twclid',
  'yclid',
  'igshid',
  '_gl',
  // Mailchimp.
  'mc_cid',
  'mc_eid',
  // Google search result links.
  'srsltid',
  // Referral and affiliate tags.
  'ref',
  'ref_',
  'tag',
  // Bing's session id, on the links of its results.
  'msockid',
  // Shopify's Catalog: the attribution it documents for its links.
  '_gsid',
  'shcgid',
  'shclid',
  // Walmart: the carousel, badge and advertisement a link was followed from. Named one by one: a
  // parameter that only starts with "ath" can be an option. What picks a condition, a seller or an
  // offer there (`conditionGroupCode`, `selectedSellerId`, `selectedOfferId`) is never listed.
  'adsredirect',
  'athasset',
  'athancid',
  'athbdg',
  'athcgid',
  'athcpid',
  'athguid',
  'athieid',
  'athpgid',
  'athstid',
  'athznid',
  // Shopify search and recommendation tracking.
  '_pos',
  '_sid',
  '_ss',
  '_psq',
  '_fid',
  '_v',
  'pr_prod_strat',
  'pr_rec_id',
  'pr_rec_pid',
  'pr_ref_pid',
  'pr_seq',
  // Alibaba and AliExpress page tracking.
  'spm',
  'scm',
]);

/**
 * Words another shop could name an option by, each tracking only with the one value seen:
 * Walmart's links carry `athena=true`.
 */
const WITH_VALUE: ReadonlyMap<string, string> = new Map([['athena', 'true']]);

/** True for a query parameter that only tracks a visit (a name in any case; every `utm_*` one). */
export function isTrackingParameter(name: string, value: string): boolean {
  const key = name.trim().toLowerCase();
  return key.startsWith('utm_') || NAMES.has(key) || WITH_VALUE.get(key) === value;
}
