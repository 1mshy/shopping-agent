// The review queue over HTTP (S§5.16): a Hono sub-app that app.ts mounts under /api, behind the
// session guard and CSRF as every protected route. The routes and their shapes are listed in
// packages/shared review-api.ts.
//
// The sheet, the list and the saves are blind (review-api.ts). The export is not: it is the imported
// file with its labels, so it says what the engine decided. With a question open it is given only to
// a request that says so, and the store keeps that it was. That guards against a look by accident,
// not against a person who wants one: they have the file they imported.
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
import { MaybeSavedError, type ReviewRefusal, type ReviewStore } from './store.ts';

export interface ReviewRoutesDeps {
  readonly store: ReviewStore;
  /** Told of what was thrown behind a 500 `not_saved` or `failed`, and of damage, for the log. */
  readonly onError: (error: unknown, context: string) => void;
}

const STATUS = {
  invalid: 400,
  not_found: 404,
  conflict: 409,
  full: 409,
  damaged: 500,
  unfinished: 409,
} as const satisfies Record<ReviewRefusal['code'], number>;

const INVALID = { code: 'invalid', message: 'The request is not valid.' } as const;
const FAILED = { code: 'failed', message: 'The server could not do this. Try again.' } as const;
const NOT_SAVED = { code: 'not_saved', message: 'This was not saved. Try again.' } as const;
const MAYBE_SAVED = {
  code: 'not_saved',
  message: 'This may not have been saved. Look at what is stored before you go on.',
} as const;

export function createReviewRoutes({ store, onError }: ReviewRoutesDeps) {
  // The log is told where, and nothing of what was sent or stored: that is a person's answers.
  const log = (c: Context, error: unknown) => onError(error, `review ${c.req.method}`);
  const refuse = (c: Context, { code, message, saved }: Omit<ReviewRefusal, 'ok'>) => {
    if (code === 'damaged') log(c, new Error(message));
    const body: ReviewApiError = { error: { code, message }, ...(saved ? { saved } : {}) };
    return c.json(body, STATUS[code]);
  };
  return new Hono()
    .onError((error, c) => {
      log(c, error);
      const saving = c.req.method === 'POST' || c.req.method === 'PUT';
      const notSaved = error instanceof MaybeSavedError ? MAYBE_SAVED : NOT_SAVED;
      return c.json({ error: saving ? notSaved : FAILED } satisfies ReviewApiError, 500);
    })
    .post('/review/files', async (c) => {
      const body = ImportReviewBody.safeParse(await jsonBody(c));
      if (!body.success) return refuse(c, INVALID);
      const result = store.import(body.data.reviewerId, body.data.file);
      if (!result.ok) return refuse(c, result);
      return c.json(result.value satisfies ImportReviewResponse, result.value.created ? 201 : 200);
    })
    .get('/review/files', (c) => {
      const { entries, damaged, unreadable } = store.list();
      for (const id of damaged) log(c, new Error(`The files in review/${id} are damaged.`));
      for (const { error } of unreadable) log(c, error);
      const message = 'This file could not be read just now. Try again.';
      return c.json({
        entries: [...entries],
        damaged: [...damaged],
        unreadable: unreadable.map(({ id }) => ({ id, message })),
      } satisfies ReviewFileList);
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
      const unfinished = c.req.query('unfinished') === 'true';
      const result = store.export(c.req.param('id'), { unfinished });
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
      log(c, new Error(`Damaged files were set aside as ${setAside}.`));
      return c.json({ setAside } satisfies ReviewSetAside);
    });
}

export type ReviewRoutes = ReturnType<typeof createReviewRoutes>;
