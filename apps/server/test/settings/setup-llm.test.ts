// GET /api/setup's `llm` step through the app as composed (S§5.12 step 3; P2-7b, fix round 1):
// passed once the wizard set `setup.llmStepDone` (a passing save or "No model yet"), and for an
// install set up through the API, while an endpoint for the `planner` or `judge` role is on.
import { afterEach, describe, expect, it } from 'vitest';
import { call } from '../auth/harness.ts';
import { claude, type Rig, rig, signIn } from '../llm/harness.ts';

let r: Rig;
afterEach(() => r?.dispose());

const llmStep = async (cookie: string) =>
  ((await (await call(r.app, '/api/setup', { cookie })).json()) as { llm: boolean }).llm;

async function create(cookie: string, role: string) {
  const res = await call(r.app, '/api/llm/endpoints', { body: claude({ role }), cookie });
  expect(res.status).toBe(201);
  const { endpoint } = (await res.json()) as { endpoint: { id: number; disabledAt: null } };
  expect(endpoint.disabledAt).toBeNull();
  return endpoint.id;
}

const stepDone = (cookie: string) =>
  call(r.app, '/api/settings/setup.llmStepDone', { method: 'PUT', body: { value: true }, cookie });

describe('the AI model step of GET /api/setup', () => {
  it('nothing done: not passed', async () => {
    r = rig();
    expect(await llmStep(await signIn(r))).toBe(false);
  });

  it('"No model yet" (the setting): passed', async () => {
    r = rig();
    const cookie = await signIn(r);
    expect((await stepDone(cookie)).status).toBe(200);
    expect(await llmStep(cookie)).toBe(true);
  });

  it('a passing save: passed, and still passed once every endpoint is off or removed', async () => {
    r = rig();
    const cookie = await signIn(r);
    const id = await create(cookie, 'planner');
    expect((await stepDone(cookie)).status).toBe(200);
    expect(await llmStep(cookie)).toBe(true);
    const off = await call(r.app, `/api/llm/endpoints/${id}/disable`, { body: {}, cookie });
    expect(off.status).toBe(200);
    expect(await llmStep(cookie)).toBe(true);
    const gone = await call(r.app, `/api/llm/endpoints/${id}`, { method: 'DELETE', cookie });
    expect(gone.status).toBe(200);
    expect(await llmStep(cookie)).toBe(true);
  });

  it('an enabled planner endpoint alone, the setting not set: passed', async () => {
    r = rig();
    const cookie = await signIn(r);
    await create(cookie, 'planner');
    expect(await llmStep(cookie)).toBe(true);
  });

  it('an enabled chat endpoint only: not passed', async () => {
    r = rig();
    const cookie = await signIn(r);
    await create(cookie, 'chat');
    expect(await llmStep(cookie)).toBe(false);
  });

  it('an enabled judge endpoint with the setting false: passed, and not once it is off', async () => {
    r = rig();
    const cookie = await signIn(r);
    const id = await create(cookie, 'judge');
    expect(await llmStep(cookie)).toBe(true);
    await call(r.app, `/api/llm/endpoints/${id}/disable`, { body: {}, cookie });
    expect(await llmStep(cookie)).toBe(false);
  });
});
