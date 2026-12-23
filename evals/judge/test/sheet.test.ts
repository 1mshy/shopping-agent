import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LABEL_RULES, sheet } from '../lib/sheet.ts';
import { CANDIDATES } from './fixtures.ts';

const items = (text: string) =>
  text
    .slice(text.indexOf('## Items'))
    .split('```json\n')
    .slice(1)
    .map((block) => JSON.parse(block.slice(0, block.indexOf('\n```'))) as Record<string, unknown>);

describe('a labelling sheet', () => {
  const [one, two] = [sheet(CANDIDATES, 'l1'), sheet(CANDIDATES, 'l2')];

  it('holds every item once, in an order of its own', () => {
    const [a, b] = [items(one), items(two)].map((x) => x.map((i) => i.sheetId as string));
    expect(a).toHaveLength(CANDIDATES.rows.length);
    expect(new Set(a).size).toBe(CANDIDATES.rows.length);
    expect([...(a ?? [])].sort()).toEqual([...(b ?? [])].sort());
    expect(a).not.toEqual(b);
    expect(a).not.toEqual([...(a ?? [])].sort());
  });

  it('shows the product and the listing, and nothing of how the row was made', () => {
    for (const item of items(one)) {
      expect(Object.keys(item)).toEqual(['sheetId', 'target', 'listing']);
      expect(Object.keys(item.listing as object).sort()).toEqual([
        'brand',
        'gtin',
        'mpn',
        'title',
        'variant',
      ]);
      expect(['description', 'identity']).toEqual(Object.keys(item.target as object).sort());
    }
    for (const row of CANDIDATES.rows) {
      expect(one).not.toContain(row.id);
      expect(one).not.toContain(row.source);
    }
    for (const word of ['twin', 'lenient', 'opened', 'H1', 'H6', 'judge']) {
      expect(new RegExp(`\\b${word}\\b`).test(one), word).toBe(false);
    }
  });

  it('describes an authored product without saying what it could be taken for', () => {
    for (const r of CANDIDATES.rows.filter((x) => x.source.startsWith('authored'))) {
      expect(String(r.facts.description), r.id).not.toMatch(/\bnot\b|\bversions?\b|same name/);
    }
  });

  it('gives the gold set’s label rules word for word', () => {
    const gold = readFileSync(new URL('../../gold/agent-label.ts', import.meta.url), 'utf8');
    expect(gold).toContain(LABEL_RULES);
    expect(one).toContain(LABEL_RULES);
  });
});
