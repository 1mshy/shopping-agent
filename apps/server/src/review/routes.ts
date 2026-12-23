// The review queue over HTTP (S§5.16): a Hono sub-app that app.ts mounts under /api, behind the
// session guard and CSRF as every protected route. The routes and their shapes are listed in
// packages/shared review-api.ts.
//
// The sheet, the list and the saves are blind (review-api.ts). The export is not: it is the imported
// file with its labels, so it says what the engine decided, to whoever is signed in and at any time.
// So did the file the person imported.
//
// What a file says is only ever a JSON body: its download has a fixed name.
import {
  ImportReviewBody,
  type ImportReviewResponse,
  type ReviewApiError,
  type ReviewFileList,
  type ReviewSetAside,
  SaveReviewAnswer,
} from '@agentic-dasher/shared';
import { type Context, Hono } from 'hono';
import { jsonBody } from '../auth/http.ts';
import type { ReviewRefusal, ReviewStore } from './store.ts';

export interface ReviewRoutesDeps {
  readonly store: ReviewStore;
  /** Told of what was thrown behind a 500 `not_saved` or `failed`, for the log. */
  readonly onError: (error: unknown, context: string) => void;
}

const STATUS = {
  invalid: 400,
  not_found: 404,
  conflict: 409,
  full: 409,
  damaged: 500,
} as const satisfies Record<ReviewRefusal['code'], number>;

function refuse(c: Context, { code, message, saved }: Omit<ReviewRefusal, 'ok'>) {
  const body: ReviewApiError = { error: { code, message }, ...(saved ? { saved } : {}) };
  return c.json(body, STATUS[code]);
}

const INVALID = { code: 'invalid', message: 'The request is not valid.' } as const;

export function createReviewRoutes({ store, onError }: ReviewRoutesDeps) {
  return new Hono()
    .onError((error, c) => {
      // The request is not logged: it holds a person's answers.
      onError(error, `review ${c.req.method}`);
      const saving = c.req.method === 'POST' || c.req.method === 'PUT';
      const refusal = saving
        ? { code: 'not_saved' as const, message: 'This was not saved. Try again.' }
        : { code: 'failed' as const, message: 'The server could not do this. Try again.' };
      return c.json({ error: refusal } satisfies ReviewApiError, 500);
    })
    .post('/review/files', async (c) => {
      const body = ImportReviewBody.safeParse(await jsonBody(c));
      if (!body.success) return refuse(c, INVALID);
      const result = store.import(body.data.reviewerId, body.data.file);
      if (!result.ok) return refuse(c, result);
      return c.json(result.value satisfies ImportReviewResponse, result.value.created ? 201 : 200);
    })
    .get('/review/files', (c) => {
      const { entries, damaged } = store.list();
      return c.json({ entries: [...entries], damaged: [...damaged] } satisfies ReviewFileList);
    })
    .get('/review/files/:id', (c) => {
      const result = store.sheet(c.req.param('id'));
      return result.ok ? c.json(result.value) : refuse(c, result);
    })
    .put('/review/files/:id/labels', async (c) => {
      const body = SaveReviewAnswer.safeParse(await jsonBody(c));
      if (!body.success) return refuse(c, INVALID);
      const result = store.save(c.req.param('id'), body.data);
      return result.ok ? c.json(result.value) : refuse(c, result);
    })
    .get('/review/files/:id/export', (c) => {
      const result = store.export(c.req.param('id'));
      if (!result.ok) return refuse(c, result);
      return c.body(result.value.json, 200, {
        'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="review.json"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
    })
    .delete('/review/files/:id', (c) => {
      const result = store.remove(c.req.param('id'));
      if (!result.ok) return refuse(c, result);
      const { setAside } = result.value;
      if (setAside === null) return c.body(null, 204);
      return c.json({ setAside } satisfies ReviewSetAside);
    });
}

export type ReviewRoutes = ReturnType<typeof createReviewRoutes>;
