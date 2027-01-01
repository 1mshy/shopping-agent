// The HTTP surface of /api. Runtime dependencies (database-backed services, sub-apps) are passed
// in, so `apps/web` can import `AppType` for the Hono RPC client and tests can assemble the app on
// a temporary database.
//
// Assembly, in order:
//   1. the session and CSRF middleware (auth/guard.ts) on every /api request. It runs first, and
//      its OPEN_ROUTES allow-list is the only way a route is reachable without a session, so a
//      route mounted anywhere below is protected by default;
//   2. request-body limits;
//   3. /api/health (open; output unchanged), the auth routes, the first-run status;
//   4. the protected sub-apps: settings, then `deps.routes` (notify's channels, the watches). A
//      further sub-app adds its own field to ProtectedRoutes and one `.route` line below.
import {
  type CookieSecureMode,
  type HealthJob,
  type HealthResponse,
  type Rung,
  WEB_BUILD_HEADER,
} from '@agentic-dasher/shared';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { clientAddress } from './auth/client.ts';
import { createGuard } from './auth/guard.ts';
import { type AppEnv, apiError } from './auth/http.ts';
import { createAuthRoutes } from './auth/routes.ts';
import type { AuthService } from './auth/types.ts';
import type { ConversationRoutes } from './chat/conversation-routes.ts';
import type { ChatRoutes } from './chat/routes.ts';
import type { LlmRoutes } from './llm/routes.ts';
import type { LlmHealth } from './llm/service.ts';
import type { NotifyRoutes } from './notify/routes.ts';
import type { ReviewRoutes } from './review/routes.ts';
import type { SearchRoutes } from './search/routes.ts';
import { createSettingsRoutes, createSetupRoutes } from './settings/routes.ts';
import type { SettingsService } from './settings/service.ts';
import type { WatchRoutes } from './watches/routes.ts';

/** The largest request body any /api route reads, but for the one below. */
export const API_BODY_LIMIT_BYTES = 64 * 1024;
/** The largest body of an import into the review queue, which holds a whole eval's review file. */
export const REVIEW_IMPORT_LIMIT_BYTES = 4 * 1024 * 1024;
/** The largest body of an auth route (a password is at most 256 characters). */
export const AUTH_BODY_LIMIT_BYTES = 4 * 1024;

/**
 * The feature sub-apps mounted under /api behind the session middleware. Each is a typed Hono
 * sub-app, so the RPC client (apps/web) sees its routes through `AppType`. To add one: a readonly
 * field here typed by its factory's return type, and a `.route('/', deps.routes.<field>)` line in
 * createApp; its paths are relative to /api. Nothing else is needed for it to be protected.
 */
export interface ProtectedRoutes {
  /** Channels: /api/channels… (notify/routes.ts, createNotifyRoutes). */
  readonly notify: NotifyRoutes;
  /**
   * Watches, listings, refresh, the in-app feed and diagnostics: /api/watches…, /api/listings…,
   * /api/refresh, /api/notifications, /api/diagnostics/… (watches/routes.ts, createWatchRoutes).
   */
  readonly watches: WatchRoutes;
  /** LLM endpoints: /api/llm/… (llm/routes.ts, createLlmRoutes). Absent: those paths are 404. */
  readonly llm?: LlmRoutes;
  /** Searches and their progress stream: /api/search… (search/routes.ts, createSearchRoutes). */
  readonly search: SearchRoutes;
  /** The chat: /api/chat/conversations… (chat/conversation-routes.ts). Absent: those are 404. */
  readonly conversations?: ConversationRoutes;
  /** The chat's proposals: /api/chat/… (chat/routes.ts, createChatRoutes). Absent: those are 404. */
  readonly chat?: ChatRoutes;
  /** The review queue: /api/review/files… (review/routes.ts). Absent: those paths are 404. */
  readonly review?: ReviewRoutes;
}

export interface AppDeps {
  version: string;
  startedAt: number;
  /** The database's migration level after start-up ran the migrations (S§5.14). */
  migrationLevel: number;
  dbOk: () => boolean;
  rssBytes: () => number;
  now?: () => number;
  /** The web build served now (web-page.ts), named in every answer; absent or null: not named. */
  webBuild?: () => string | null;
  /** The fetch rungs this build can use; none when the runtime is not built (tests). */
  rungs?: readonly Rung[];
  /** The scheduler's jobs, for health; absent when the runtime is not built (tests). */
  jobs?: () => readonly HealthJob[];
  /** Host names answered besides addresses and local names (ALLOWED_HOSTS; auth/host.ts). */
  allowedHosts?: readonly string[];
  /** Owner password and sessions (auth/service.ts). */
  auth: AuthService;
  /** Settings (settings/service.ts). */
  settings: SettingsService;
  routes: ProtectedRoutes;
  /** Per role, whether an endpoint is configured and its breaker open, for health (no names). */
  llmHealth?: () => LlmHealth;
}

export function createApp(deps: AppDeps) {
  const now = deps.now ?? Date.now;
  const { auth, settings } = deps;
  const trustProxy = () => settings.get('auth.trustProxy');
  const cookieSecure = (): CookieSecureMode => settings.get('auth.cookieSecure');
  const limit = (maxSize: number) =>
    bodyLimit({
      maxSize,
      onError: (c) => c.json(apiError('payload_too_large', 'the request body is too large'), 413),
    });
  const [tooLarge, importTooLarge] = [
    limit(API_BODY_LIMIT_BYTES),
    limit(REVIEW_IMPORT_LIMIT_BYTES),
  ];
  const isImport = (c: Context) => c.req.method === 'POST' && c.req.path === '/api/review/files';

  return (
    new Hono<AppEnv>()
      .basePath('/api')
      .use('*', createGuard({ auth, trustProxy, allowedHosts: deps.allowedHosts ?? [] }))
      // After the guard: a request it refuses is told nothing. The name is in the page itself, which is
      // open to anyone.
      .use('*', async (c, next) => {
        await next();
        const build = deps.webBuild?.() ?? null;
        if (build !== null) c.header(WEB_BUILD_HEADER, build);
      })
      .use('*', (c, next) => (isImport(c) ? importTooLarge : tooLarge)(c, next))
      .use('/auth/*', limit(AUTH_BODY_LIMIT_BYTES))
      .get('/health', (c) => {
        const db = deps.dbOk() ? 'ok' : 'error';
        const body: HealthResponse = {
          status: db === 'ok' ? 'ok' : 'degraded',
          version: deps.version,
          uptimeS: Math.max(0, (now() - deps.startedAt) / 1000),
          db,
          migrationLevel: deps.migrationLevel,
          rssBytes: deps.rssBytes(),
          rungs: [...(deps.rungs ?? [])],
          jobs: [...(deps.jobs?.() ?? [])],
        };
        // Read under a guard: a broken database leaves the answer as it always was, without `llm`.
        let llm: object = {};
        try {
          if (deps.llmHealth !== undefined && db === 'ok') llm = { llm: deps.llmHealth() };
        } catch {
          llm = {};
        }
        return c.json({ ...body, ...llm }, db === 'ok' ? 200 : 503);
      })
      .route(
        '/auth',
        createAuthRoutes({
          auth,
          clientAddress: (c) => clientAddress(c, trustProxy()),
          cookieSecure,
          trustProxy,
        }),
      )
      .route(
        '/setup',
        createSetupRoutes({
          passwordSet: () => auth.passwordSet(),
          isSet: (key) => settings.isSet(key),
          llmStepDone: () => settings.get('setup.llmStepDone'),
          // An install set up through the API: an endpoint on for a role the search uses.
          llmEnabled: () => {
            const health = deps.llmHealth?.();
            return (
              health?.['planner']?.configured === true || health?.['judge']?.configured === true
            );
          },
        }),
      )
      // Protected from here on (and above, except what OPEN_ROUTES lists).
      .route('/settings', createSettingsRoutes(settings))
      .route('/', deps.routes.notify)
      .route('/', deps.routes.watches)
      .route('/', deps.routes.llm ?? (new Hono<AppEnv>() as unknown as LlmRoutes))
      .route('/', deps.routes.search)
      .route(
        '/',
        deps.routes.conversations ?? (new Hono<AppEnv>() as unknown as ConversationRoutes),
      )
      .route('/', deps.routes.chat ?? (new Hono<AppEnv>() as unknown as ChatRoutes))
      .route('/', deps.routes.review ?? (new Hono<AppEnv>() as unknown as ReviewRoutes))
  );
}

export type AppType = ReturnType<typeof createApp>;
