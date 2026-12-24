// The assembled app with the review routes on a store of the test's own, and nothing else mounted
// but the auth routes and the settings. Its sessions are the harness's.
import { Hono } from 'hono';
import { createApp } from '../../src/app.ts';
import { createReviewRoutes } from '../../src/review/routes.ts';
import type { ReviewStore } from '../../src/review/store.ts';
import type { Harness } from '../auth/harness.ts';

export function reviewApp(
  h: Harness,
  store: ReviewStore,
  onError: (error: unknown, context: string) => void = () => {},
) {
  const none = () => new Hono() as never;
  return createApp({
    version: '1.2.3',
    startedAt: h.clock.now(),
    migrationLevel: 0,
    now: h.clock.now,
    dbOk: () => true,
    rssBytes: () => 0,
    auth: h.auth,
    settings: h.settings,
    routes: {
      notify: none(),
      watches: none(),
      search: none(),
      review: createReviewRoutes({ store, onError }),
    },
  });
}
