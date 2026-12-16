// The endpoint API (S§5.12 LLM step and Settings, S§5.13, S§5.15 human-only door), mounted under
// /api behind the session and CSRF guard like every route not on its open list (auth/guard.ts):
//
//   GET    /llm/endpoints               every endpoint (never its key: `hasKey`, `keyState`)
//   POST   /llm/endpoints               save, probe, enable when it passes (201)
//   GET    /llm/endpoints/:id
//   PATCH  /llm/endpoints/:id           change; a new wire, base URL, model or key probes again
//   DELETE /llm/endpoints/:id
//   POST   /llm/endpoints/:id/enable    { replace? } swaps out the role's current endpoint
//   POST   /llm/endpoints/:id/disable
//   POST   /llm/endpoints/:id/probe     probe again: fills an empty record, else the difference
//   PUT    /llm/endpoints/:id/record    { capabilities?, prices? } edited by hand
//   POST   /llm/models                  { key }: the Messages wire's model list (ids and names)
//
// Bodies are validated with zod at the boundary (store.ts); a refusal names the failing paths and
// never echoes a value. No response carries a key. An unexpected error (a database error after the
// busy timeout) is a fixed JSON 500, logged as a code and a type only: never the framework's
// default dump, whose parameters can hold a base URL and a ciphertext.
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { type AppEnv, apiError, jsonBody } from '../auth/http.ts';
import type { LlmService } from './service.ts';
import { LlmError } from './store.ts';

function refusal(c: Context, error: unknown) {
  if (!(error instanceof LlmError)) throw error;
  const [status, code] = (
    {
      invalid: [400, 'invalid'],
      not_found: [404, 'not_found'],
      conflict: [409, 'already_set'],
      refused: [400, 'invalid_credentials'],
      unavailable: [502, 'invalid'],
    } as const
  )[error.code];
  return c.json(apiError(code, error.message, error.fields), status);
}

async function answer(c: Context, status: ContentfulStatusCode, work: () => unknown) {
  try {
    return c.json((await work()) as object, status);
  } catch (error) {
    return refusal(c, error);
  }
}

/** The path's endpoint id; an id that is not one is an endpoint that does not exist. */
function idOf(c: Context): number {
  const text = c.req.param('id') ?? '';
  if (!/^[1-9][0-9]{0,14}$/.test(text)) throw new LlmError('not_found', 'no such endpoint');
  return Number(text);
}

export function createLlmRoutes(llm: LlmService) {
  const at = '/llm/endpoints/:id';
  return new Hono<AppEnv>()
    .onError((error, c) => {
      llm.routeError(error);
      const message = 'the request could not be completed';
      return c.json({ error: { code: 'internal', message, fields: [] } }, 500);
    })
    .get('/llm/endpoints', (c) => c.json({ endpoints: llm.list() }, 200))
    .post('/llm/endpoints', (c) =>
      answer(c, 201, async () => llm.create(await jsonBody(c), c.req.raw.signal)),
    )
    .get(at, (c) => answer(c, 200, () => ({ endpoint: llm.get(idOf(c)) })))
    .patch(at, (c) =>
      answer(c, 200, async () => llm.update(idOf(c), await jsonBody(c), c.req.raw.signal)),
    )
    .delete(at, (c) =>
      answer(c, 200, () => {
        llm.remove(idOf(c));
        return { deleted: true };
      }),
    )
    .post(`${at}/enable`, (c) =>
      answer(c, 200, async () => ({ endpoint: llm.enable(idOf(c), await jsonBody(c)) })),
    )
    .post(`${at}/disable`, (c) => answer(c, 200, () => ({ endpoint: llm.disable(idOf(c)) })))
    .post(`${at}/probe`, (c) => answer(c, 200, () => llm.probe(idOf(c), c.req.raw.signal)))
    .put(`${at}/record`, (c) =>
      answer(c, 200, async () => ({ endpoint: llm.editRecord(idOf(c), await jsonBody(c)) })),
    )
    .post('/llm/models', (c) =>
      answer(c, 200, async () => ({
        models: await llm.listModels(await jsonBody(c), c.req.raw.signal),
      })),
    );
}

export type LlmRoutes = ReturnType<typeof createLlmRoutes>;
