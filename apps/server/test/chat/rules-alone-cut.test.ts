// `identity_checked_by_rules_only` where a search's result was cut to fit (`fitted`): it is said of the
// rows that are left, and of the headline, which stands whole also where its own row was cut.

import { schema } from '@agentic-dasher/db';
import type { DecidedBy } from '@agentic-dasher/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { RESULT_MAX_BYTES } from '../../src/chat/tools/common.ts';
import { ROWS_PER_GROUP } from '../../src/chat/tools/search-products.ts';
import type { SearchRunView } from '../../src/search/types.ts';
import { Clock, insertListing, insertStore } from '../sweep/harness.ts';
import { Chat } from './harness.ts';

const FIELD = 'identity_checked_by_rules_only';
const GROUPS = ['exact', 'substitute', 'used', 'set_apart'] as const;
const LAST = GROUPS.length * ROWS_PER_GROUP - 1;

let chat: Chat;
beforeEach(() => {
  chat = new Chat();
});
afterEach(() => chat.dispose());

/**
 * What the tool answers of a stored search whose four groups are full, every row of it the very product:
 * `byRules` is the one row that title rules decided, an identifier the others; `headline`, the row that
 * leads. A long title makes the result too large, so that the last rows are left out.
 */
async function answered(title: string, byRules: number, headline: number) {
  const clock = new Clock();
  const ids = Array.from({ length: LAST + 1 }, () => {
    const id = insertListing(chat.db, clock, { storeId: insertStore(chat.db) });
    chat.db.orm.update(schema.listing).set({ title }).run();
    return id;
  });
  const decidedBy = (i: number): DecidedBy => (i === byRules ? 'rules' : 'identifier');
  const price = { amountMinor: 9_000, currency: 'CAD' };
  const rows = ids.map((listingId, i) => ({
    ...{ listingId, observationId: listingId, storeId: 1, host: 'x.example.ca', condition: 'new' },
    ...{ trustTier: 'known', relation: 'exact', decidedBy: decidedBy(i), section: 'ranked' },
    ...{ group: 'exact', apart: null, price, availability: 'in' },
    observedAt: '2026-12-08T10:00:00.000Z',
  }));
  const group = (i: number) => rows.slice(i * ROWS_PER_GROUP, (i + 1) * ROWS_PER_GROUP);
  const lead = rows[headline];
  const result = {
    headline: { ...lead, qualifiedStores: 3 },
    noHeadline: null,
    groups: { exact: group(0), substitute: group(1), used: group(2) },
    apart: group(3),
  };
  const view = {
    ...{ id: 5, status: 'completed', coverage: { sources: [] } },
    result: { kind: 'ranked', rulesOnly: false, result },
  } as unknown as SearchRunView;
  const search = {
    start: () => ({ ok: true, searchRunId: 5, status: 'running' }) as const,
    settled: async () => {},
    cancel: () => ({ ok: false, status: null }),
    get: () => view,
  };
  const answer = await chat.call('search_products', { query: 'x' }, { services: { search } });
  const { json, text } = answer;
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(RESULT_MAX_BYTES);
  const shown = GROUPS.flatMap((g) =>
    json[g].rows.map((r: { readonly listing_id: number }) => ids.indexOf(r.listing_id)),
  );
  expect(json.headline.listing_id).toBe(ids[headline]);
  return { json, shown };
}
const SHORT_TITLE = 'Acme ZX100';
const LONG_TITLE = '<é'.repeat(150);

it('is not said for a row that was cut: no match by rules is shown', async () => {
  const whole = await answered(SHORT_TITLE, LAST, 0);
  expect(whole.shown).toContain(LAST);
  expect(whole.json[FIELD]).toBe(true);

  const cut = await answered(LONG_TITLE, LAST, 0);
  expect(cut.shown).toContain(0);
  expect(cut.shown).not.toContain(LAST);
  expect(cut.json).not.toHaveProperty(FIELD);
});

it('is said for a headline by rules whose own row was cut', async () => {
  const { json, shown } = await answered(LONG_TITLE, LAST, LAST);
  expect(shown).toContain(0);
  expect(shown).not.toContain(LAST);
  expect(json.headline.match_decided_by).toBe('rules');
  expect(json[FIELD]).toBe(true);
});
