// The endpoint service's tests (P2-1e): the assembled app on a real temporary SQLite file, the
// real SecretBox, a fake clock, and scripted endpoints. Nothing here talks to the network: every
// request the service, the probe, the prefill or the health job sends goes to a routed fetch.
import { HEALTH_PROBE_PROMPT } from '@agentic-dasher/agent';
import { type Database, schema } from '@agentic-dasher/db';
import type { Context } from 'hono';
import {
  type ChatServer,
  chatServer,
  json,
  lastUserText,
  MODEL,
  messagesRoute,
  type Reply,
  type RoutedFetch,
  routed,
  type Seen,
} from '../../../../packages/llm/test/probe/helpers.ts';
import { createApp } from '../../src/app.ts';
import { type AppEnv, createAuthService, sessionOf } from '../../src/auth/index.ts';
import { createLlmRoutes, createLlmService, type LlmService } from '../../src/llm/index.ts';
import { createChannelService, createNotifyRoutes } from '../../src/notify/index.ts';
import { createSearchService } from '../../src/search/index.ts';
import { createSearchRoutes } from '../../src/search/routes.ts';
import { createSecretBox, type SecretBox } from '../../src/secrets/index.ts';
import { createSettingsService, userMarket } from '../../src/settings/index.ts';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { CHEAP, Clock, call, PASSWORD, TEST_KEY, TempDb, tokenOf } from '../auth/harness.ts';

export { json, MODEL, type Reply, type Seen };

/** Stand-ins for real keys (not credentials): 40 characters each, no run shared. */
export const KEY = 'sk-test-Zq8vX2mN4pR7tY1wK6jH3gF9dS5aL0cB';
export const OTHER_KEY = 'sk-test-Mn5Bv8Cx2Zl4Kj7Hg1Fd9Sa3Qw6Er0Ty';

export const MESSAGES_BASE = 'https://api.anthropic.com/v1';
export const LOCAL_BASE = 'http://127.0.0.1:8080/v1';
export const LOCAL_MODEL = 'local-model';

/** A llama.cpp-like local server: its model list, a context size, no reasoning. */
export const LOCAL: ChatServer = {
  model: LOCAL_MODEL,
  models: { object: 'list', data: [{ id: LOCAL_MODEL, object: 'model', owned_by: 'local' }] },
  props: { default_generation_settings: { n_ctx: 16384 } },
  reasoning: null,
  usageInStream: true,
};

const local = chatServer(LOCAL);

const unauthorised = (what: string, sent: string | undefined): Reply =>
  json(
    {
      type: 'error',
      error: { type: 'authentication_error', message: `invalid ${what}: ${sent ?? '(none)'}` },
    },
    401,
  );

/**
 * The scripted endpoints. `api.anthropic.com` answers the committed Haiku 5.5 recordings and a model
 * list, for KEY only; any other host is the local server, which takes KEY as a bearer token, or no
 * key at all when `keyless`. A refusal echoes the key it was sent, as some providers do, so the
 * scrub is tested on a real echo.
 */
export function endpoints(options: { keyless?: boolean; key?: string; basePath?: string } = {}) {
  const expected = options.key ?? KEY;
  const server =
    options.basePath === undefined ? local : chatServer({ ...LOCAL, basePath: options.basePath });
  return (req: Seen): Reply => {
    if (new URL(req.url).host === 'api.anthropic.com') {
      if (req.headers['x-api-key'] !== expected)
        return unauthorised('x-api-key', req.headers['x-api-key']);
      if (req.method === 'GET' && req.path === '/v1/models') {
        return json({
          data: [
            {
              type: 'model',
              id: MODEL,
              display_name: 'Claude Haiku 5.5',
              created_at: '2026-10-01T00:00:00Z',
            },
            {
              type: 'model',
              id: 'claude-other',
              display_name: 'Claude Other',
              created_at: '2026-09-01T00:00:00Z',
            },
          ],
          has_more: false,
          first_id: MODEL,
          last_id: 'claude-other',
        });
      }
      // No recording holds the health probe's question: it gets the reply recorded at its output cap
      // (16 tokens, cut short), the answer to a request of the same shape.
      if (req.method === 'POST' && lastUserText(req.body) === HEALTH_PROBE_PROMPT.user) {
        const messages = [{ role: 'user', content: 'Count to ten.' }];
        return messagesRoute({ ...req, body: { ...req.body, messages } });
      }
      return messagesRoute(req);
    }
    const auth = req.headers.authorization;
    if (options.keyless ? auth !== undefined : auth !== `Bearer ${expected}`) {
      return unauthorised('bearer token', auth);
    }
    return server(req);
  };
}

/** A connection that cannot be made. */
export const unreachable = (): Reply => ({
  reject: new TypeError('fetch failed: connect ECONNREFUSED'),
});

export interface RigOptions {
  /** The secrets key (another one stands for a changed master key). */
  readonly secretKey?: Uint8Array;
  /** An existing database file to open again (a restart). */
  readonly temp?: TempDb;
  readonly env?: Record<string, string | undefined>;
  /** The health check's database probe; the connection's ping by default. */
  readonly dbOk?: () => boolean;
}

export interface Rig {
  readonly settings: ReturnType<typeof createSettingsService>;
  readonly temp: TempDb;
  readonly db: Database;
  readonly clock: Clock;
  readonly secrets: SecretBox;
  /** Every line the service logged. */
  readonly logs: string[];
  /** What the endpoints answer; replace it to change the script. */
  route: (req: Seen) => Reply;
  /** What the public model lists answer; no prefill by default. */
  prefillRoute: (req: Seen) => Reply;
  readonly fetch: RoutedFetch;
  readonly prefillFetch: RoutedFetch;
  readonly service: LlmService;
  readonly app: ReturnType<typeof createApp>;
  dispose(): void;
}

export function rig(options: RigOptions = {}): Rig {
  const temp = options.temp ?? new TempDb();
  const { db } = temp;
  const clock = new Clock();
  const secrets = createSecretBox(options.secretKey ?? TEST_KEY);
  const logs: string[] = [];
  const r = {
    route: endpoints(),
    prefillRoute: (_req: Seen): Reply => unreachable(),
  };
  const fetch = routed((req) => r.route(req));
  const prefillFetch = routed((req) => r.prefillRoute(req));
  const settings = createSettingsService({ db, secrets, env: options.env ?? {} });
  const service = createLlmService({
    db,
    secrets,
    now: clock.now,
    prefill: () => settings.get('llm.prefill'),
    fetch,
    prefillFetch,
    log: (line) => logs.push(line),
  });
  const auth = createAuthService({ db, now: clock.now, argon2: CHEAP });
  const channels = createChannelService({ db, secrets, now: clock.now });
  const profileId = (c: Context) => sessionOf(c as Context<AppEnv>).profileId;
  const app = createApp({
    version: '1.2.3',
    startedAt: clock.now() - 2_500,
    migrationLevel: 11,
    now: clock.now,
    dbOk: options.dbOk ?? (() => db.ping()),
    rssBytes: () => 42,
    auth,
    settings,
    llmHealth: () => service.health(),
    routes: {
      notify: createNotifyRoutes({ channels, profileId }),
      watches: createWatchRoutes({
        db,
        watches: createWatchService({ db, now: clock.now, market: () => userMarket(settings) }),
        refresh: () => ({ runId: 1, joined: false }),
        now: clock.now,
        profileId,
      }),
      llm: createLlmRoutes(service),
      search: createSearchRoutes({
        db,
        search: createSearchService({
          db,
          now: clock.now,
          market: () => userMarket(settings),
          fetcher: { get: () => Promise.reject(new Error('no network in tests')) },
        }),
        now: clock.now,
        profileId,
      }),
    },
  });
  return Object.assign(r, {
    settings,
    temp,
    db,
    clock,
    secrets,
    logs,
    fetch,
    prefillFetch,
    service,
    app,
    dispose: () => {
      if (options.temp === undefined) temp.dispose();
    },
  });
}

/** Signs the owner up and returns the session token. */
export async function signIn(r: Rig): Promise<string> {
  const res = await call(r.app, '/api/auth/setup', { body: { password: PASSWORD } });
  const token = tokenOf(res);
  if (res.status !== 201 || token === undefined) throw new Error(`setup answered ${res.status}`);
  return token;
}

export const signal = () => new AbortController().signal;

/** A Messages endpoint as the wizard's "Anthropic (Claude)" choice saves it. */
export const claude = (over: Record<string, unknown> = {}) => ({
  name: 'Claude Haiku',
  wire: 'anthropic_messages',
  model: MODEL,
  role: 'judge',
  key: KEY,
  ...over,
});

/** A local OpenAI-compatible endpoint. */
export const localEndpoint = (over: Record<string, unknown> = {}) => ({
  name: 'Local model',
  wire: 'chat_completions',
  baseUrl: LOCAL_BASE,
  model: LOCAL_MODEL,
  role: 'planner',
  key: KEY,
  ...over,
});

export function rowOf(db: Database, id: number) {
  const rows = db.orm.select().from(schema.llmEndpoint).all();
  return rows.find((row) => row.id === id);
}

/** The requests the endpoints saw (not the public lists). */
export const sent = (r: Rig) => r.fetch.seen;

/** Whether any 12-character run of `key` appears in `text`. */
export function leaks(text: string, key: string): boolean {
  for (let i = 0; i + 12 <= key.length; i++) if (text.includes(key.slice(i, i + 12))) return true;
  return false;
}
