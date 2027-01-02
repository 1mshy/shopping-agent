import { isTrackingParameter } from '@agentic-dasher/core';
import { describe, expect, it } from 'vitest';
import { PAGE_KEY_VERSION, pageKey } from '../lib/page.ts';

const same = (...urls: string[]) => new Set(urls.map(pageKey)).size === 1;
const page = 'https://shop.example/products/x';

describe('the page a listing is counted under', () => {
  it('is one whatever the engine already cleans', () => {
    expect(same(page, `${page}?utm_source=a&ref=b`, `${page}?gclid=1#top`)).toBe(true);
    expect(same(`${page}?b=2&a=1`, `${page}?a=1&b=2`)).toBe(true);
  });
  it('is one whatever a search result, a shop search or a collection added', () => {
    for (const name of ['srsltid', '_pos', '_sid', '_psq', '_ss', '_v', '_POS']) {
      expect([name, same(page, `${page}?${name}=abc`)]).toEqual([name, true]);
    }
    expect(same(page, `${page}/`)).toBe(true);
    expect(same(page, 'https://www.shop.example/products/x')).toBe(true);
    expect(same(page, 'https://shop.example/collections/sale/products/x')).toBe(true);
    expect(
      same(
        'https://www.shop.example/collections/sale/products/x/',
        'https://shop.example/products/x?srsltid=abc',
      ),
    ).toBe(true);
    expect(
      same(
        'https://shop.example/en-ca/collections/sale/products/x?_pos=1&variant=7',
        'https://shop.example/en-ca/products/x?variant=7',
      ),
    ).toBe(true);
  });
  it('is one whatever parameter the product knows to track a visit', () => {
    // These names are what version 3 folds: change them and the version together.
    expect(PAGE_KEY_VERSION).toBe(3);
    const engine = ['utm_source', 'utm_x', 'fbclid', 'gclid', 'ref', 'ref_', 'tag'];
    const folded = ['srsltid', '_pos', '_sid', '_psq', '_ss', '_v'];
    const click = 'gclsrc gbraid wbraid gad_source dclid msclkid ttclid twclid yclid igshid _gl';
    const others =
      'mc_cid mc_eid _fid pr_prod_strat pr_rec_id pr_rec_pid pr_ref_pid pr_seq spm scm';
    const walmart =
      'adsRedirect athAsset athancid athbdg athcgid athcpid athguid athieid athpgid athstid athznid';
    const added = `${walmart} _gsid shcgid shclid msockid`;
    const names = [...engine, ...folded, ...`${click} ${others} ${added}`.split(' ')];
    for (const name of [...names, ...names.map((n) => n.toUpperCase())]) {
      expect([name, isTrackingParameter(name, 'abc')]).toEqual([name, true]);
      expect([name, pageKey(`${page}?${name}=abc&variant=7`)]).toEqual([name, `${page}?variant=7`]);
    }
    // A word, tracking with this value only.
    expect(same(page, `${page}?athena=true`)).toBe(true);
  });
  it('is another for another variant, parameter, path, market or shop', () => {
    const others = [
      page,
      `${page}?variant=1`,
      `${page}?variant=2`,
      `${page}?variant=11`,
      `${page}?variant=12`,
      `${page}?currency=CAD`,
      `${page}?currency=USD`,
      `${page}?color=red`,
      `${page}?pos=1`,
      `${page}?athena=Red`,
      `${page}?conditionGroupCode=2`,
      `${page}?selectedSellerId=A`,
      'https://shop.example/products/y',
      'https://shop.example/en-ca/products/x',
      'http://shop.example/products/x',
      'https://shop.example/collections/sale',
      'https://shop.example/collections/products/x',
      'https://shop.example/blog/collections/sale/products/x',
      'https://m.shop.example/products/x',
      'https://shop.example:8443/products/x',
      'https://wwwshop.example/products/x',
    ];
    expect(others.map(pageKey)).toEqual(others);
  });
  it('is the root of a site with or without its slash', () => {
    expect(same('https://shop.example', 'https://www.shop.example/')).toBe(true);
  });
  it('is the text itself for what the engine takes as no link', () => {
    const long = `https://shop.example/${'a'.repeat(1_000)}`;
    for (const text of ['no page recorded at shop.example', long]) expect(pageKey(text)).toBe(text);
  });
});
