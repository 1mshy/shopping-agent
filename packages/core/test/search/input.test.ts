// S§5.6 step 1: the interpret call is skipped for exact URLs and clear names (S§5.4).
import { describe, expect, it } from 'vitest';
import { normaliseWatchInput, searchInputPath } from '../../src/index.ts';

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
    expect(searchInputPath('shop.example.ca/p/1')).toMatchObject({
      path: 'deterministic',
      input: { kind: 'url', url: 'https://shop.example.ca/p/1' },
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

  it('sends a number that fails its check digit to the interpret call', () => {
    expect(searchInputPath('4006381333932')).toMatchObject({ path: 'interpret' });
  });

  it('takes a brand or line word with a model code down the deterministic path', () => {
    expect(searchInputPath('DeWalt  DCD793D1')).toEqual({
      ok: true,
      path: 'deterministic',
      input: { kind: 'model_name', name: 'DeWalt DCD793D1', codes: ['dcd793d1'] },
      key: 'query:dewalt dcd793d1',
    });
    expect(searchInputPath('Sony WH-1000XM5')).toMatchObject({
      path: 'deterministic',
      input: { kind: 'model_name' },
    });
  });

  it('sends a bare code, a short code, a need or a part to the interpret call', () => {
    for (const name of [
      'dcd793d1',
      'macbook air m2',
      'cheap wireless headphones',
      'iphone 15 pro',
      'case for sony wh-1000xm5',
    ]) {
      expect(searchInputPath(name)).toEqual({
        ok: true,
        path: 'interpret',
        name,
        key: `query:${name}`,
      });
    }
  });

  it('refuses what watch intake refuses', () => {
    expect(searchInputPath('   ')).toEqual({ ok: false, refusal: 'not_one_link_or_name' });
    expect(searchInputPath('a\nb')).toEqual({ ok: false, refusal: 'not_one_link_or_name' });
    expect(searchInputPath('ftp://example.com/x')).toEqual({
      ok: false,
      refusal: 'not_an_http_link',
    });
  });
});
