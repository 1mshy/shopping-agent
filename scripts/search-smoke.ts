// One fast search from the command line (unit P2-6a2's live smoke), rules only: a temporary
// database, the server's own composition root (the real fetcher, the Shopify Global Catalog on its
// door, the directory, and the SearXNG instance SEARXNG_URL names; without it, no web search), and
// the market given. Prints the grouped result (per row: its condition, trust tier and headline
// exclusions), the coverage record, and the progress log's length and whether its sequence is
// 1..n with no gap; then deletes the database.
// It contacts stores, the Catalog and the search engine: run it only when live requests are meant.
//
// Usage: SEARXNG_URL=http://localhost:8888 node scripts/search-smoke.ts "<name, link or barcode>" [country] [currency] [language]
// Example: node scripts/search-smoke.ts "Bambu Lab A1 mini" CA CAD en
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/server/src/runtime.ts';
import type { StoredResult } from '../apps/server/src/search/index.ts';
import { createSecretBox } from '../apps/server/src/secrets/index.ts';
import { ensureDefaultProfile, migrate, openDatabase, schema } from '../packages/db/src/index.ts';
import { MinorUnitCurrency } from '../packages/shared/src/index.ts';

const [input, country = 'CA', currencyArg = 'CAD', language = 'en'] = process.argv.slice(2);
if (input === undefined || input.trim() === '') {
  console.error(
    'usage: node scripts/search-smoke.ts "<name, link or barcode>" [country] [currency] [language]',
  );
  process.exit(2);
}
const currency = MinorUnitCurrency.parse(currencyArg);
const market = { country, currency, language };

const dir = mkdtempSync(join(tmpdir(), 'dasher-search-smoke-'));
const db = openDatabase(join(dir, 'smoke.db'));
migrate(db);
ensureDefaultProfile(db);
const runtime = createRuntime({
  db,
  dataDir: dir,
  secrets: createSecretBox(new Uint8Array(32).fill(1)),
  market: () => market,
  robotsMode: () => 'ignore',
  search: { searxngUrl: process.env.SEARXNG_URL?.trim() || null },
  onError: (error, context) => console.error(`${context}: ${String(error)}`),
});

function money(m: { amountMinor: number; currency: string } | null): string {
  return m === null ? '-' : `${m.amountMinor} ${m.currency} (minor units)`;
}

try {
  const started = runtime.search.start({ input, origin: 'user' });
  if (!started.ok) throw new Error(`not started: ${started.code}: ${started.message}`);
  const t0 = Date.now();
  await runtime.search.settled(started.searchRunId);
  const view = runtime.search.get(started.searchRunId);
  console.info(`search ${started.searchRunId}: ${view?.status} in ${Date.now() - t0} ms`);
  console.info(`intent: ${JSON.stringify(view?.intent)}`);
  const stored = view?.result as StoredResult | null;
  if (stored?.kind === 'ranked') {
    const r = stored.result;
    const url = (id: number) =>
      db.orm
        .select()
        .from(schema.listing)
        .all()
        .find((l) => l.id === id)?.urlCanonical ?? '?';
    console.info(
      `headline: ${r.headline ? `${money(r.headline.price)} ${url(r.headline.listingId)}` : `none (${r.noHeadline})`}`,
    );
    const rows = [
      ...(['exact', 'substitute', 'used'] as const).flatMap((g) =>
        r.groups[g].map((row) => ({ where: `${g}/${row.section}`, row })),
      ),
      ...r.apart.map((row) => ({ where: `apart/${row.apart}`, row })),
    ];
    console.table(
      rows.map(({ where, row }) => ({
        group: where,
        host: row.host,
        price: money(row.price),
        stock: row.availability ?? '-',
        condition: row.condition,
        trust: row.trustTier ?? '-',
        relation: `${row.relation} (${row.decidedBy ?? 'no verdict'})`,
        exclusions: row.exclusions.length > 0 ? row.exclusions.join(',') : '-',
        url: url(row.listingId),
      })),
    );
  } else {
    console.info(`result: ${JSON.stringify(stored)}`);
  }
  console.table(
    (view?.coverage?.sources ?? []).map((s) => ({
      source:
        s.kind === 'store'
          ? s.host
          : s.kind === 'web_search'
            ? s.engine
            : s.kind === 'marketplace'
              ? s.adapterId
              : 'catalog',
      kind: s.kind,
      enabled: s.enabled,
      attempted: s.attempted,
      completed: s.completed,
      walled: s.walled,
      timedOut: s.timedOut,
      unverified: s.foundUnverified,
      verified: s.verified,
    })),
  );
  const events = runtime.search.events(started.searchRunId);
  const gapless = events.every((e, i) => e.seq === i + 1);
  console.info(
    `events: ${events.length}, sequence 1..${events.length} ${gapless ? 'with no gap' : 'HAS A GAP'}, last: ${events.at(-1)?.event ?? 'none'}`,
  );
} finally {
  await runtime.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
