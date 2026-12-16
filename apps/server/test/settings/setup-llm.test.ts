// GET /api/setup's `llm` step through the app as composed (S§5.12 step 3; P2-7b): passed while
// an endpoint is switched on, not passed once it is switched off, and passed by "No model yet".
import { afterEach, describe, expect, it } from 'vitest';
import { call } from '../auth/harness.ts';
import { claude, type Rig, rig, signIn } from '../llm/harness.ts';

let r: Rig;
afterEach(() => r?.dispose());

const llmStep = async (cookie: string) =>
  ((await (await call(r.app, '/api/setup', { cookie })).json()) as { llm: boolean }).llm;

describe('the AI model step of GET /api/setup', () => {
  it('follows whether an endpoint is switched on, and the skip setting', async () => {
    r = rig();
    const cookie = await signIn(r);
    expect(await llmStep(cookie)).toBe(false);

    const created = await call(r.app, '/api/llm/endpoints', { body: claude(), cookie });
    expect(created.status).toBe(201);
    const { endpoint } = (await created.json()) as { endpoint: { id: number; disabledAt: null } };
    expect(endpoint.disabledAt).toBeNull();
    expect(await llmStep(cookie)).toBe(true);

    const off = await call(r.app, `/api/llm/endpoints/${endpoint.id}/disable`, {
      body: {},
      cookie,
    });
    expect(off.status).toBe(200);
    expect(await llmStep(cookie)).toBe(false);

    const skip = await call(r.app, '/api/settings/setup.llmSkipped', {
      method: 'PUT',
      body: { value: true },
      cookie,
    });
    expect(skip.status).toBe(200);
    expect(await llmStep(cookie)).toBe(true);
  });
});
