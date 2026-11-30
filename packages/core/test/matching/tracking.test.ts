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
      expect(isTrackingParameter(name), name).toBe(true);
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
      expect(isTrackingParameter(name), name).toBe(true);
    }
  });

  it('never calls a variant or option parameter tracking', () => {
    for (const name of ['variant', 'sku', 'id', 'color', 'size', 'v', 'pos', 'gl']) {
      expect(isTrackingParameter(name), name).toBe(false);
    }
  });
});
