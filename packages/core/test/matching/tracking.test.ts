// One list of the query parameters that only track a visit (review of PR 52): intake never stores
// them as variant options, and every one the listing fingerprint drops is among them.
import { describe, expect, it } from 'vitest';
import { cleanUrl, isTrackingParameter } from '../../src/index.ts';

const FINGERPRINT_DROPS = [
  'utm_source',
  'UTM_Campaign',
  'gclid',
  'gbraid',
  'wbraid',
  'fbclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'srsltid',
  'ref',
  'ref_',
  '_pos',
  '_sid',
  '_ss',
  '_psq',
  '_v',
  'spm',
  'scm',
];

describe('isTrackingParameter', () => {
  it('covers every parameter the listing fingerprint drops, and the common click ids', () => {
    for (const name of FINGERPRINT_DROPS) {
      expect(isTrackingParameter(name, '1'), name).toBe(true);
      // The fingerprint's own clean URL drops it too (its list is frozen: stored keys depend on it).
      expect(cleanUrl(`https://shop.example.ca/p?${name}=1&color=Red`)).toBe(
        'https://shop.example.ca/p?color=Red',
      );
    }
    for (const name of [
      'gad_source',
      'gclsrc',
      '_gl',
      'ttclid',
      'twclid',
      'dclid',
      'tag',
      'pr_seq',
    ]) {
      expect(isTrackingParameter(name, '1'), name).toBe(true);
    }
  });

  it("covers what Walmart's links, Shopify's Catalog and Bing add", () => {
    const walmart =
      'adsRedirect athAsset athancid athbdg athcgid athcpid athguid athieid athpgid athstid athznid';
    for (const name of [...walmart.split(' '), '_gsid', 'shcgid', 'shclid', 'msockid']) {
      expect(isTrackingParameter(name, '1'), name).toBe(true);
      // The listing fingerprint's own list is frozen: a stored verdict's key keeps the name.
      expect(cleanUrl(`https://shop.example.ca/p?${name}=1`)).toBe(
        `https://shop.example.ca/p?${name}=1`,
      );
    }
  });

  it("takes Walmart's `athena`, a word, only with the one value its links carry", () => {
    for (const name of ['athena', 'Athena', 'ATHENA']) {
      expect(isTrackingParameter(name, 'true'), name).toBe(true);
      for (const value of ['Red', '', '1', 'false', 'true blue', 'True', 'TRUE', ' true']) {
        expect(isTrackingParameter(name, value), `${name}=${value}`).toBe(false);
      }
    }
    expect(cleanUrl('https://shop.example.ca/p?athena=true')).toBe(
      'https://shop.example.ca/p?athena=true',
    );
  });

  it('takes a name with a space about it, as a link pasted with a stray one has', () => {
    for (const query of ['?%20gclid=1', '?color=Red&+utm_source=x', '?athena+=true']) {
      const [name, value] = [...new URL(`https://shop.example.ca/p${query}`).searchParams].at(
        -1,
      ) as [string, string];
      expect(isTrackingParameter(name, value), query).toBe(true);
    }
  });

  it('never calls a variant or option parameter tracking', () => {
    for (const name of ['variant', 'sku', 'id', 'color', 'size', 'v', 'pos', 'gl']) {
      expect(isTrackingParameter(name, '1'), name).toBe(false);
    }
    // Walmart's own that pick a condition, a seller or an offer.
    for (const name of ['conditionGroupCode', 'selectedSellerId', 'selectedOfferId']) {
      expect(isTrackingParameter(name, '1'), name).toBe(false);
    }
    // Names that only look like a tracking one, or that another shop could use for an option.
    const words = 'ath athlon athlete athletic athletics athletic_size';
    const ids = 'shId shopId shadeId shapeId shadowId';
    const short = 'ssp sp from classType th psc';
    for (const name of `${words} ${ids} ${short}`.split(' ')) {
      expect(isTrackingParameter(name, '1'), name).toBe(false);
    }
  });
});
