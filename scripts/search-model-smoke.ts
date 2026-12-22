// One fast search with its model steps on (unit P2-6c's live smoke): interpret, the batched judge
// and the summary through the harness, on the server's own composition root. The endpoints are
// saved through the endpoint service (apps/server/src/llm), once for the `planner` role and once for
// the `judge` role, on the native Messages wire with the key from CLAUDE_API_KEY; saving runs the
// capability probe (about 9 requests a role). The database is kept between runs (a fixed folder
// under the system's temporary directory, or SMOKE_DIR), so a second run reuses the saved endpoints
// (no probe) and shows the judge's cached verdicts; `--fresh` starts again from an empty one. The
// folder is owner-only and its box key is a random file in it. `--summary` turns the summary step
// on for this run (the server leaves it off).
//
// Prints: the interpreted intent and its queries; per judged listing, its relation and whether it
// came from the cache; the summary's segments; the result table as search-smoke.ts prints it; per
// model call its prompt version, input, cache-read, output and reasoning tokens, its cost and the
// cost's source, and its time; the run's totals and budget hits. The key is never printed, and
// every line is scrubbed of it before it is written.
// It contacts the model provider, stores, the Catalog and the search engine: run it by hand only.
//
// Usage: CLAUDE_API_KEY=… SEARXNG_URL=http://localhost:8888 node scripts/search-model-smoke.ts "<name>" [model] [country] [currency] [language] [--fresh] [--summary]
// Example: node scripts/search-model-smoke.ts "Bambu Lab A1 mini" claude-haiku-5-5 CA CAD en
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLlmService } from '../apps/server/src/llm/index.ts';
import { createRuntime } from '../apps/server/src/runtime.ts';
import type { StoredResult } from '../apps/server/src/search/index.ts';
import { createSecretBox, loadOrCreateKey } from '../apps/server/src/secrets/index.ts';
import type { RunEvent } from '../packages/agent/src/index.ts';
import { ensureDefaultProfile, migrate, openDatabase, schema } from '../packages/db/src/index.ts';
import { EndpointKey } from '../packages/llm/src/index.ts';
import { MinorUnitCurrency } from '../packages/shared/src/index.ts';

const args = process.argv.slice(2).filter((a) => a !== '--fresh' && a !== '--summary');
const fresh = process.argv.includes('--fresh');
// The summary step is off in the server (fix round 1); `--summary` turns it on for this run only.
const summary = process.argv.includes('--summary');
const [input, model = 'claude-haiku-5-5', country = 'CA', currencyArg = 'CAD', language = 'en'] =
  args;
if (input === undefined || input.trim() === '') {
  console.error(
    'usage: node scripts/search-model-smoke.ts "<name>" [model] [country] [currency] [language] [--fresh] [--summary]',
  );
  process.exit(2);
}
const keyText = process.env.CLAUDE_API_KEY ?? '';
if (keyText === '') {
  console.error('search-model-smoke: CLAUDE_API_KEY is empty or unset');
  process.exit(2);
}
const key = new EndpointKey(keyText);
const say = (line: string) => process.stdout.write(`${key.scrub(line)}\n`);
const table = (rows: readonly Record<string, unknown>[]) => {
  for (const row of rows) say(JSON.stringify(row));
};
const currency = MinorUnitCurrency.parse(currencyArg);
const market = { country, currency, language };

const dir = process.env.SMOKE_DIR?.trim() || join(tmpdir(), 'dasher-search-model-smoke');
if (fresh) rmSync(dir, { recursive: true, force: true });
// Owner-only: the database holds the key, encrypted with the box key beside it.
mkdirSync(dir, { recursive: true, mode: 0o700 });
chmodSync(dir, 0o700);
const db = openDatabase(join(dir, 'smoke.db'));
migrate(db);
ensureDefaultProfile(db);
// The server's own box key: a random key file beside the database (`secret.key`, mode 0600), as a
// real install has, so a reused database still decrypts its endpoints and nothing in the repo does.
const secrets = createSecretBox(loadOrCreateKey({ dataDir: dir }).key);
const now = Date.now;
const llm = createLlmService({ db, secrets, now, log: (line) => say(`llm: ${line}`) });

for (const role of ['planner', 'judge'] as const) {
  const served = llm.forRole(role);
  if (served !== null && served.model === model) {
    say(`${role}: endpoint ${served.endpointId} reused (no probe)`);
    continue;
  }
  const saved = await llm.create(
    {
      name: `smoke ${role}`,
      model,
      role,
      wire: 'anthropic_messages',
      key: keyText,
      replace: true,
    },
    AbortSignal.timeout(90_000),
  );
  const probe = saved.probe;
  say(
    `${role}: endpoint ${saved.endpoint.id} saved; probe ${probe.ok ? 'passed' : `failed (${probe.reason})`}`,
  );
  if (!probe.ok) process.exitCode = 1;
}

const events: { searchRunId: number; event: RunEvent }[] = [];
const verdicts: Record<string, unknown>[] = [];
const runtime = createRuntime({
  db,
  dataDir: dir,
  secrets,
  market: () => market,
  robotsMode: () => 'ignore',
  search: {
    searxngUrl: process.env.SEARXNG_URL?.trim() || null,
    endpointFor: (role) => llm.forRole(role),
    modelHooks: {
      summary,
      onEvent: (searchRunId, event) => events.push({ searchRunId, event }),
      onVerdict: (_, v) => verdicts.push({ ...v }),
    },
  },
  onError: (error, context) => say(`${context}: ${error instanceof Error ? error.name : 'error'}`),
});

const money = (m: { amountMinor: number; currency: string } | null) =>
  m === null ? '-' : `${m.amountMinor} ${m.currency} (minor units)`;

try {
  const started = runtime.search.start({ input, origin: 'user' });
  if (!started.ok) throw new Error(`not started: ${started.code}`);
  const t0 = Date.now();
  await runtime.search.settled(started.searchRunId);
  const view = runtime.search.get(started.searchRunId);
  say(`search ${started.searchRunId}: ${view?.status} in ${Date.now() - t0} ms`);
  const plan = runtime.search
    .events(started.searchRunId)
    .find((e) => e.event === 'block' && e.block.type === 'plan');
  if (plan?.event === 'block' && plan.block.type === 'plan') {
    say(`intent: ${JSON.stringify(plan.block.intent)}`);
    say(`queries (the planner's): ${JSON.stringify(plan.block.queries)}`);
  }
  say('judged listings:');
  table(verdicts);
  const summary = runtime.search
    .events(started.searchRunId)
    .find((e) => e.event === 'block' && e.block.type === 'summary');
  say(
    `summary: ${summary?.event === 'block' && summary.block.type === 'summary' ? JSON.stringify(summary.block.segments) : 'none'}`,
  );
  const stored = view?.result as StoredResult | null;
  if (stored?.kind === 'ranked') {
    const r = stored.result;
    const listings = db.orm.select().from(schema.listing).all();
    const url = (id: number) => listings.find((l) => l.id === id)?.urlCanonical ?? '?';
    say(`rules only: ${stored.rulesOnly}`);
    say(
      `headline: ${r.headline ? `${money(r.headline.price)} ${url(r.headline.listingId)}` : `none (${r.noHeadline})`}`,
    );
    table(
      [
        ...(['exact', 'substitute', 'used'] as const).flatMap((g) =>
          r.groups[g].map((row) => ({ where: `${g}/${row.section}`, row })),
        ),
        ...r.apart.map((row) => ({ where: `apart/${row.apart}`, row })),
      ].map(({ where, row }) => ({
        group: where,
        host: row.host,
        price: money(row.price),
        stock: row.availability ?? '-',
        condition: row.condition,
        relation: `${row.relation} (${row.decidedBy ?? 'no verdict'})`,
        url: url(row.listingId),
      })),
    );
  } else {
    say(`result: ${JSON.stringify(stored)}`);
  }
  say('model calls:');
  table(
    events.flatMap(({ event: e }) =>
      e.type === 'model_call'
        ? [
            {
              index: e.index,
              role: e.role,
              promptVersion: e.promptVersion,
              ms: e.endedAt - e.startedAt,
              attempts: e.attempts.length,
              input: e.usage['gen_ai.usage.input_tokens'],
              cacheRead: e.usage['gen_ai.usage.cache_read.input_tokens'],
              output: e.usage['gen_ai.usage.output_tokens'],
              reasoning: e.usage['gen_ai.usage.reasoning.output_tokens'],
              cost: e.cost.source === 'none' ? null : e.cost.amountNanos,
              costSource: e.cost.source,
              stop: e.reply?.stop.kind ?? e.failure?.kind ?? null,
            },
          ]
        : [],
    ),
  );
  for (const { event: e } of events) {
    if (e.type === 'budget_hit') say(`budget hit: ${e.budget}`);
    if (e.type === 'money_cap_unenforced') say(`money cap not enforced: ${e.reason}`);
    if (e.type === 'run_ended') {
      say(
        `run: ${e.status}, ${e.turns} turns, usage ${JSON.stringify(e.usage)}, cost ${JSON.stringify(e.cost)}, budget hits ${JSON.stringify(e.budgetHits)}`,
      );
    }
  }
  const row = db.orm.select().from(schema.searchRun).all().at(-1);
  say(`search_run.run_id: ${row?.runId ?? 'none'}`);
} finally {
  await runtime.stop();
  db.close();
}
