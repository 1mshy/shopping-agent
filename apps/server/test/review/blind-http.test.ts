// The blind property of blind.test.ts, of what a browser gets: for two files that differ only in what
// the engine decided (twins.ts), every answer has the same status, the same headers and the same
// body until the answer that reveals the difference is given.
//
// The export is the exception, and this says how far it goes: its body is the imported file with the
// labels in it, so it holds what the import held, whenever it is asked for. Nothing else of it (the
// status, the headers, the labels) tells the twins apart.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { call, type Harness, harness, setUp } from '../auth/harness.ts';
import { reviewApp } from './http.ts';
import { type SyntheticFile, tempStore } from './synthetic.ts';
import { walkOf } from './twins.ts';

// As in blind.test.ts: waiting for the disk is most of the time of these walks.
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  fsyncSync: () => {},
}));

let h: Harness;
let cookie: string;
beforeAll(async () => {
  h = harness();
  cookie = await setUp(h);
});
afterAll(() => h.dispose());

/** A file apart from its labels, and the labels in it by question. */
function taken(file: SyntheticFile) {
  const labels: [string, unknown][] = [];
  const bare = structuredClone(file);
  const take = (label: Record<string, unknown>, id: string) => {
    for (const [field, value] of Object.entries(label)) {
      if (value !== null) labels.push([`${field} ${id}`, value]);
      label[field] = null;
    }
  };
  for (const p of bare.products) {
    take(p.label, p.id);
    for (const l of p.listings) {
      take(l.label, l.id);
      for (const o of l.offers) take(o.label, o.id);
    }
  }
  const { reviewerId, reviewedAt } = bare.review;
  Object.assign(bare.review, { reviewerId: null, reviewedAt: null });
  return { bare, labels: [...labels, ['by', reviewerId], ['at', reviewedAt]].sort() };
}

it('answers the same of two files that differ only in what the engine called exact', {
  timeout: 120_000,
}, async () => {
  const seen = { differed: 0, statuses: new Map<number, number>(), labels: 0, prices: 0 };
  for (let seed = 0; seed < 80; seed++) {
    const { one, two, differs, next } = walkOf(seed);
    const stores = [tempStore(), tempStore()] as const;
    try {
      const sides = [
        { file: one, app: reviewApp(h, stores[0].open()) },
        { file: two, app: reviewApp(h, stores[1].open()) },
      ] as const;
      const id = one.fingerprint.slice(0, 16);
      const answer = async (
        side: (typeof sides)[number],
        method: string,
        path: string,
        body?: unknown,
      ) => {
        const res = await call(side.app, `/api/review/files${path}`, { method, body, cookie });
        const text = await res.text();
        return { status: res.status, headers: [...res.headers].sort(), text };
      };
      const same = async (method: string, path = '', body?: (file: SyntheticFile) => unknown) => {
        const [x, y] = [
          await answer(sides[0], method, path, body?.(one)),
          await answer(sides[1], method, path, body?.(two)),
        ];
        expect(y, `seed ${seed}: ${method} ${path}`).toEqual(x);
        seen.statuses.set(x.status, (seen.statuses.get(x.status) ?? 0) + 1);
        return x;
      };
      const exports = async () => {
        const [x, y] = [
          await answer(sides[0], 'GET', `/${id}/export?unfinished=true`),
          await answer(sides[1], 'GET', `/${id}/export?unfinished=true`),
        ];
        expect([y.status, y.headers]).toEqual([x.status, x.headers]);
        const [a, b] = [taken(JSON.parse(x.text)), taken(JSON.parse(y.text))];
        expect([a.bare, b.bare]).toEqual([one, two]);
        expect(b.labels).toEqual(a.labels);
        return a.labels.length;
      };
      const read = async () => {
        await same('GET');
        await same('GET', `/${id}`);
        // Whether a question is still open is all a plain export tells, before and after.
        if (differs) expect((await same('GET', `/${id}/export`)).status).toBe(409);
      };

      const bring = (file: SyntheticFile) => ({ reviewerId: 'l1', file });
      expect((await same('POST', '', bring)).status).toBe(201);
      await read();
      await exports();
      for (let step = 0; step < 40; step++) {
        const asked = next();
        if (asked === null) break;
        const { status } = await same('PUT', `/${id}/labels`, () => asked.body);
        if (status === 200) asked.taken();
        if (step % 8 === 0) await read();
      }
      await read();
      // Again, and as another reviewer's; a delete, which is refused when there are answers.
      await same('POST', '', bring);
      await same('POST', '', (file) => ({ reviewerId: 'l2', file }));
      seen.labels += await exports();
      const last = JSON.parse((await same('GET', `/${id}`)).text);
      seen.prices += last.progress.prices.shown;
      await same('DELETE', `/${id}`);
      await same('GET', `/${id}/export`.replace(id, '0'.repeat(16)));
      if (differs) seen.differed += 1;
    } finally {
      for (const store of stores) store.close();
    }
  }
  // Not vacuous: the walks are of files that differ, and they answer, are refused and conflict.
  expect(seen.differed).toBeGreaterThan(30);
  expect(seen.labels).toBeGreaterThan(400);
  expect(seen.prices).toBeGreaterThan(50);
  for (const status of [200, 201, 404, 409]) {
    expect(seen.statuses.get(status) ?? 0, `${status}`).toBeGreaterThan(50);
  }
});
