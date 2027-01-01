// One batch through the server's own judge step (`createSearchModels`), exactly as a search runs it:
// its prompt, ladder, repair, effort, caps and harness run. Nothing of the prompt or of the reading of
// a reply is here. Every batch has a new database, so no verdict of an earlier one can answer it.
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunEvent } from '@agentic-dasher/agent';
import { MATCHER_VERSION } from '@agentic-dasher/core';
import { costFromPrices, EndpointKey, type ProbeFetch } from '@agentic-dasher/llm';
import {
  type EndpointCapabilities,
  type EndpointPrices,
  MatchRelation,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { z } from 'zod';
import { createLlmService } from '../../../apps/server/src/llm/index.ts';
import { MESSAGES_BASE_URL } from '../../../apps/server/src/llm/store.ts';
import { createSqliteRunStore } from '../../../apps/server/src/runs/index.ts';
import {
  createSearchModels,
  FAST_SEARCH_MAX_SPEND,
  type ModelEndpoint,
} from '../../../apps/server/src/search/model/index.ts';
import type { JudgeRequest } from '../../../apps/server/src/search/types.ts';
import { SEARCH_DEADLINE_MS } from '../../../apps/server/src/search/types.ts';
import {
  createSecretBox,
  KEY_FILE_NAME,
  loadOrCreateKey,
} from '../../../apps/server/src/secrets/index.ts';
import {
  type Database,
  DEFAULT_PROFILE_ID,
  ensureDefaultProfile,
  migrate,
  openDatabase,
  schema,
} from '../../../packages/db/src/index.ts';
import { enforcesCap, UsageError } from '../../search/lib/options.ts';
import { type Batch, PARTS } from './plan.ts';
import { intentOf, judgeListing } from './rows.ts';
import { atEnd } from './tidy.ts';

/** The harness holds each batch's run to this; the runner reserves it before the batch starts. */
export const WORST_BATCH_NANOS = FAST_SEARCH_MAX_SPEND.amountNanos;

export const BatchRecord = z.strictObject({
  formatVersion: z.literal(1),
  kind: z.literal('batch'),
  key: z.string(),
  part: z.enum(PARTS),
  trial: z.int().min(1),
  /** 2: asked once more, since no model reply came back the first time (attempts.ts). */
  attempt: z.union([z.literal(1), z.literal(2)]),
  /** The rows sent, in the order sent. */
  rows: z.array(z.string()).min(1),
  /** `failed`: the step gave nothing. A row with no verdict is not accepted. */
  status: z.enum(['answered', 'partial', 'failed']),
  verdicts: z.record(z.string(), MatchRelation),
  differingAttrs: z.record(z.string(), z.array(z.string())),
  /** Null when the cost is not known: it is then booked at its worst case. */
  costNanos: z.int().nullable(),
  startedAt: z.string(),
  wallMs: z.number(),
  model: z.string(),
  promptVersions: z.array(z.string()),
  matcherVersion: z.string(),
  /** Each model call as the harness recorded it, and the step's log codes. */
  calls: z.array(z.unknown()),
  log: z.array(z.unknown()),
});
export type BatchRecord = z.infer<typeof BatchRecord>;

/** Puts a batch's listings where the judge step looks for them and gives the request it is asked. */
export function requestOf(db: Database, batch: Batch, now: number, signal: AbortSignal) {
  const at = new Date(now).toISOString();
  const ids = batch.rows.map(({ id, listing }, i) => {
    const storeId = db.orm
      .insert(schema.store)
      .values({
        host: `shop-${i + 1}.example`,
        marketPrefix: '',
        platform: 'unknown',
        baseCurrency: 'CAD',
        isShop: 'yes',
        trustTier: 'unverified',
        trustReasons: [],
        source: 'pasted',
        consecutiveErrors: 0,
      })
      .returning()
      .get().id;
    const listingId = db.orm
      .insert(schema.listing)
      .values({
        storeId,
        channel: 'retail',
        urlCanonical: `https://shop-${i + 1}.example/p/${i + 1}`,
        sellerKind: 'first_party',
        condition: 'unknown',
        currency: 'unknown',
        title: listing.title,
        variant: { ...listing.variant },
        trackable: false,
        firstSeenAt: at,
        lastSeenAt: at,
        consecutiveErrors: 0,
      })
      .returning()
      .get().id;
    return { id, listingId, listing };
  });
  const request: JudgeRequest = {
    intent: intentOf(batch.ask),
    listings: ids.map(({ listing, listingId }) => judgeListing(listing, listingId)),
    signal,
    deadline: now + SEARCH_DEADLINE_MS,
  };
  return { request, rowOf: new Map(ids.map((x) => [x.listingId, x.id])) };
}

/** What the endpoint's probe settled, as the run's manifest keeps it. */
export interface Endpoint {
  readonly prices: EndpointPrices | null;
  readonly capabilities: EndpointCapabilities;
}
export interface Probed {
  readonly probeNanos: number | null;
  readonly endpoint: Endpoint;
}

export interface Lab {
  judge(batch: Batch): Promise<BatchRecord>;
  /** What the endpoint's probe cost; null when not known or when none was made. */
  readonly probeNanos: number | null;
  readonly endpoint: Endpoint;
  close(): void;
}

export interface LabOptions {
  /** The judge's endpoint for a batch's database: the saved one, or a test's scripted one. */
  readonly endpointFor: (db: Database) => ModelEndpoint | null;
  readonly model: string;
  /** Takes the key out of a text before it is kept. */
  readonly clean: (text: string) => string;
  /** Prepares the database every batch starts from. */
  readonly prepare?: (template: Database, dir: string) => Promise<Probed>;
}

/** An owner-only temporary folder with a template database; each batch works on a copy of it. */
export async function openLab(options: LabOptions): Promise<Lab> {
  const dir = mkdtempSync(join(tmpdir(), 'dasher-judge-eval-'));
  chmodSync(dir, 0o700);
  // The key goes first, whatever follows. Then each database closes, since Windows cannot delete a
  // folder that has one open, and one that fails to close keeps no other open. The first failure is
  // thrown at the end; on Windows a database that stays open also leaves its folder, without the key.
  const open = new Set<Database>();
  const close = atEnd(() => {
    const failures: unknown[] = [];
    const attempt = (step: () => void) => {
      try {
        step();
      } catch (error) {
        failures.push(error);
      }
    };
    attempt(() => rmSync(join(dir, KEY_FILE_NAME), { force: true }));
    for (const db of open) attempt(() => db.close());
    attempt(() => rmSync(dir, { recursive: true, force: true }));
    if (failures.length > 0) throw failures[0];
  });
  const template = openDatabase(join(dir, 'template.db'));
  open.add(template);
  let probed: Probed;
  try {
    migrate(template);
    ensureDefaultProfile(template);
    probed = (await options.prepare?.(template, dir)) ?? {
      probeNanos: null,
      endpoint: { prices: null, capabilities: UNKNOWN_CAPABILITIES },
    };
  } catch (error) {
    close();
    throw error;
  }
  let n = 0;
  async function judge(batch: Batch): Promise<BatchRecord> {
    n += 1;
    const file = join(dir, `batch-${n}.db`);
    template.backupTo(file);
    const db = openDatabase(file);
    open.add(db);
    try {
      const events: RunEvent[] = [];
      const log: unknown[] = [];
      const cancelled = new AbortController().signal;
      const now = Date.now();
      const { request, rowOf } = requestOf(db, batch, now, cancelled);
      const steps = createSearchModels({
        db,
        store: createSqliteRunStore({ db, now: Date.now }),
        endpointFor: (role) => (role === 'judge' ? options.endpointFor(db) : null),
        now: Date.now,
        log: (record) => log.push(record),
        onEvent: (_, event) => events.push(event),
      })({
        searchRunId: 1,
        profileId: DEFAULT_PROFILE_ID,
        cancelled,
        deadline: request.deadline,
      });
      if (steps.judge === undefined) throw new Error('no endpoint serves the judge');
      const t0 = performance.now();
      const answer = await steps.judge(request);
      await steps.end?.('completed');
      const wallMs = performance.now() - t0;
      const given = answer ?? [];
      const verdicts = Object.fromEntries(
        given.map((v) => [rowOf.get(v.listingId) as string, v.relation]),
      );
      const stored = db.orm.select().from(schema.matchVerdict).all();
      const ended = events.find((e) => e.type === 'run_ended');
      const cost = ended?.type === 'run_ended' ? ended.cost : null;
      const calls = events.filter((e) => e.type === 'model_call');
      const judged = Object.keys(verdicts).length;
      const record = {
        formatVersion: 1,
        kind: 'batch',
        key: batch.key,
        part: batch.part,
        trial: batch.trial,
        attempt: 1,
        rows: batch.rows.map((r) => r.id),
        status: judged === 0 ? 'failed' : judged < batch.rows.length ? 'partial' : 'answered',
        verdicts,
        // The cache is written in the order of the verdicts; a row it could not take has none.
        differingAttrs:
          stored.length === judged
            ? Object.fromEntries(
                Object.keys(verdicts).map((id, i) => [id, stored[i]?.differingAttrs ?? []]),
              )
            : {},
        costNanos:
          cost === null || cost.source === 'none' || cost.currency !== 'USD'
            ? null
            : cost.amountNanos,
        startedAt: new Date(now).toISOString(),
        wallMs,
        model: options.model,
        promptVersions: [...new Set(calls.map((c) => c.promptVersion))],
        matcherVersion: MATCHER_VERSION,
        calls,
        log,
      };
      return BatchRecord.parse(JSON.parse(options.clean(JSON.stringify(record))));
    } finally {
      db.close();
      open.delete(db);
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
    }
  }
  return { judge, ...probed, close };
}

/** The base URL to save, from CLAUDE_API_URL: none when it is unset or is the service's own default. */
export function baseUrlFrom(raw: string | undefined): string | undefined {
  const bare = (url: string) => url.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  if (raw === undefined || raw.trim() === '' || bare(raw) === bare(MESSAGES_BASE_URL)) {
    return undefined;
  }
  return `${bare(raw)}/v1`;
}

/** The real endpoint: saved once through the endpoint service, which probes it. */
export function openLiveLab(options: {
  readonly model: string;
  readonly keyText: string;
  readonly baseUrl: string | undefined;
  readonly say: (line: string) => void;
  /** For tests: the endpoint's transport and the public model lists'; the network's by default. */
  readonly fetch?: ProbeFetch;
  readonly prefillFetch?: ProbeFetch;
}): Promise<Lab> {
  const key = new EndpointKey(options.keyText);
  let box: ReturnType<typeof createSecretBox> | null = null;
  const serviceOf = (db: Database) => {
    if (box === null) throw new Error('the endpoint is not saved yet');
    return createLlmService({
      db,
      secrets: box,
      now: Date.now,
      log: (line) => options.say(key.scrub(`llm: ${line}`)),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.prefillFetch === undefined ? {} : { prefillFetch: options.prefillFetch }),
    });
  };
  return openLab({
    model: options.model,
    clean: (text) => key.scrub(text),
    endpointFor: (db) => serviceOf(db).forRole('judge'),
    prepare: async (template, dir) => {
      box = createSecretBox(loadOrCreateKey({ dataDir: dir }).key);
      const service = serviceOf(template);
      const { probe } = await service.create(
        {
          name: 'judge eval',
          model: options.model,
          role: 'judge',
          wire: 'anthropic_messages',
          key: options.keyText,
          ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
        },
        AbortSignal.timeout(90_000),
      );
      if (!probe.ok) throw new Error(`the endpoint's probe failed: ${probe.reason}`);
      const served = service.forRole('judge');
      const prices = served?.prices ?? null;
      if (served === null || prices === null || !enforcesCap(prices)) {
        throw new UsageError(
          `the price of ${options.model} could not be read, so no money cap would hold`,
        );
      }
      const cost = costFromPrices(probe.spend.usage, prices);
      return {
        probeNanos: cost.source === 'none' || cost.currency !== 'USD' ? null : cost.amountNanos,
        endpoint: { prices, capabilities: served.capabilities },
      };
    },
  });
}
