import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  ImportReviewResponse,
  ReviewApiError,
  ReviewFileList,
  ReviewSaved,
  ReviewSetAside,
  ReviewSheet,
} from '@agentic-dasher/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_REVIEW_FILES, ReviewStore } from '../../src/review/store.ts';
import {
  type CallOptions,
  call,
  type Harness,
  harness,
  SAME_ORIGIN,
  setUp,
} from '../auth/harness.ts';
import { reviewApp } from './http.ts';
import { best, listing, offer, pair, reviewFile, save, tempStore } from './synthetic.ts';

/**
 * `reads` and `cuts`: how many reads of a file, and cuts of one, still work. `bad`: no file under a
 * folder of this name can be read.
 */
const disk = vi.hoisted(() => {
  const endless = Number.POSITIVE_INFINITY;
  const well = { full: false, reads: endless, cuts: endless, bad: null as string | null };
  return {
    ...well,
    mend() {
      Object.assign(this, well);
    },
  };
});
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const fsyncSync = (fd: number) => {
    if (disk.full) throw new Error('ENOSPC');
    fs.fsyncSync(fd);
  };
  const readFileSync = (...args: Parameters<typeof fs.readFileSync>) => {
    if (disk.reads-- <= 0) throw new Error('EMFILE');
    if (disk.bad !== null && String(args[0]).includes(disk.bad)) throw new Error('EIO');
    return fs.readFileSync(...args);
  };
  const ftruncateSync = (fd: number, length: number) => {
    if (disk.cuts-- <= 0) throw new Error('EIO');
    fs.ftruncateSync(fd, length);
  };
  return { ...fs, fsyncSync, readFileSync, ftruncateSync };
});

let h: Harness;
let cookie: string;
beforeAll(async () => {
  h = harness();
  cookie = await setUp(h);
});
afterAll(() => h.dispose());

let store: ReturnType<typeof tempStore>;
let app: Harness['app'];
const failed = vi.fn();
beforeEach(() => {
  disk.mend();
  failed.mockClear();
  store = tempStore();
  app = reviewApp(h, store.open(), failed);
});
afterEach(() => store.close());

const FILES = '/api/review/files';
const ID = reviewFile().fingerprint.slice(0, 16);
const ask = (method: string, path = '', body?: unknown) =>
  call(app, `${FILES}${path}`, { method, body, cookie });
const bring = (file: unknown = reviewFile(), reviewerId = 'l1') =>
  ask('POST', '', { reviewerId, file });
const put = (question: string, unit: string, value: unknown, was: unknown = null) =>
  ask('PUT', `/${ID}/labels`, save(question, unit, value, was));
const exported = async () =>
  (await (await ask('GET', `/${ID}/export?unfinished=true`)).json()) as ReturnType<
    typeof reviewFile
  >;
/** Status and code of a refusal, whose body is one of the queue's own with a sentence to show. */
const refusal = async (res: Response) => {
  const { error } = ReviewApiError.parse(await res.json());
  expect(error.message).toMatch(/^[A-Z].*\.$/);
  return [res.status, error.code];
};
const log = () => readFileSync(store.log(ID), 'utf8');

describe('the review routes', () => {
  it('take a file, list it, show it, store its answers and give it back', async () => {
    const file = reviewFile();
    const created = await bring(file);
    expect(created.status).toBe(201);
    const { created: isNew, entry } = ImportReviewResponse.parse(await created.json());
    expect([isNew, entry.id]).toEqual([true, ID]);
    const again = await bring(file);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ created: false, entry });

    const list = await ask('GET');
    expect(list.status).toBe(200);
    const others = { damaged: [], unreadable: [] };
    expect(ReviewFileList.parse(await list.json())).toEqual({ entries: [entry], ...others });
    const sheet = await ask('GET', `/${ID}`);
    expect(sheet.status).toBe(200);
    expect(ReviewSheet.parse(await sheet.json()).pairs.map((p) => p.id)).toEqual(['p1', 'p2']);

    const saved = await put('relation', 'p1-l1', 'variant');
    expect(saved.status).toBe(200);
    const { progress } = ReviewSaved.parse(await saved.json());
    expect(progress.relations).toEqual({ answered: 1, total: 4, changed: 0 });
    const { review, ...rest } = await exported();
    const label = { relation: 'variant', note: null };
    const labelled = pair('p1', [{ ...listing('p1-l1'), label }, listing('p1-l2')]);
    const { review: before, ...expected } = file;
    expect(rest).toEqual({ ...expected, products: [labelled, file.products[1]] });
    expect(review).toEqual({ ...before, reviewerId: 'l1', reviewedAt: expect.any(String) });
  });

  it('give an unfinished file back only to a request that says it is one', async () => {
    await bring(reviewFile([pair('p1', [listing('l1', [])])]));
    await put('relation', 'l1', 'exact');
    for (const query of ['', '?unfinished', '?unfinished=1', '?unfinished=false', '?other=true']) {
      const res = await ask('GET', `/${ID}/export${query}`);
      expect(res.headers.get('content-disposition')).toBeNull();
      expect([query, res.status, await res.json()]).toEqual([
        query,
        409,
        { error: { code: 'unfinished', message: 'Not every question is answered yet.' } },
      ]);
    }
    const sheet = async () => ReviewSheet.parse(await (await ask('GET', `/${ID}`)).json());
    expect((await sheet()).unfinishedExportAt).toBeNull();
    const given = await ask('GET', `/${ID}/export?unfinished=true`);
    expect(given.status).toBe(200);
    expect(given.headers.get('content-disposition')).toBe('attachment; filename="review.json"');
    expect((await sheet()).unfinishedExportAt).toEqual(expect.any(String));
    await put('best', 'p1', { found: false });
    expect((await ask('GET', `/${ID}/export`)).status).toBe(409);
    await put('headline', 'p1', 'no');
    expect((await ask('GET', `/${ID}/export`)).status).toBe(200);
  });

  it('delete a file without an answer, and keep one with an answer', async () => {
    await bring();
    await put('pair_note', 'p1', 'a note');
    expect(await refusal(await ask('DELETE', `/${ID}`))).toEqual([409, 'conflict']);
    expect((await ask('GET', `/${ID}`)).status).toBe(200);
    await put('pair_note', 'p1', null, 'a note');
    const gone = await ask('DELETE', `/${ID}`);
    expect([gone.status, await gone.text()]).toEqual([204, '']);
    expect(await refusal(await ask('GET', `/${ID}`))).toEqual([404, 'not_found']);
  });

  it('refuse what is not a review file, not a save, or not JSON', async () => {
    const invalid = [400, 'invalid'];
    expect(await refusal(await bring({ kind: 'other' }))).toEqual(invalid);
    expect(await refusal(await bring(reviewFile(), 'Ada L'))).toEqual(invalid);
    expect(await refusal(await ask('POST', '', { reviewerId: 'l1' }))).toEqual(invalid);
    const more = { reviewerId: 'l1', file: reviewFile(), more: 1 };
    expect(await refusal(await ask('POST', '', more))).toEqual(invalid);
    expect(await refusal(await ask('POST'))).toEqual(invalid);
    expect(existsSync(store.dirOf(ID))).toBe(false);

    await bring();
    expect(await refusal(await ask('PUT', `/${ID}/labels`))).toEqual(invalid);
    expect(await refusal(await put('relation', 'p1-l1', 'maybe'))).toEqual(invalid);
    expect(await refusal(await put('shown', 'p1-l1', 'yes'))).toEqual(invalid);
    expect(await refusal(await put('best', 'p1', best('12', 'USD')))).toEqual(invalid);
    const { was: _, ...unseen } = save('relation', 'p1-l1', 'exact');
    expect(await refusal(await ask('PUT', `/${ID}/labels`, unseen))).toEqual(invalid);
    expect(log()).toBe('');
  });

  it('refuse a file nested so deep that it could not be given back', async () => {
    // As text: neither could the harness write it.
    const nested = (levels: number) =>
      `{"later":${'['.repeat(levels)}${']'.repeat(levels)},${JSON.stringify(reviewFile()).slice(1)}`;
    const bringText = (file: string) =>
      app.request(`http://localhost${FILES}`, {
        method: 'POST',
        headers: { ...SAME_ORIGIN, Cookie: `dasher_session=${cookie}` },
        body: `{"reviewerId":"l1","file":${file}}`,
      });
    for (const levels of [5_000, 200_000]) {
      expect(await refusal(await bringText(nested(levels)))).toEqual([400, 'invalid']);
    }
    expect(existsSync(store.dirOf(ID))).toBe(false);
    expect((await bringText(nested(40))).status).toBe(201);
    expect(await exported()).toEqual(JSON.parse(nested(40)));
  });

  it('say when the queue is full, and when a stored file cannot be read', async () => {
    for (let i = 1; i < MAX_REVIEW_FILES; i++) await bring(reviewFile([], `file ${i}`));
    await bring();
    expect(await refusal(await bring(reviewFile([], 'one more')))).toEqual([409, 'full']);
    appendFileSync(store.log(ID), 'not a line\n');
    for (const [method, path, body] of [
      ['GET', ''],
      ['GET', '/export'],
      ['PUT', '/labels', save('relation', 'p1-l1', 'exact')],
    ] as const) {
      expect(await refusal(await ask(method, `/${ID}${path}`, body))).toEqual([500, 'damaged']);
    }
    expect(await refusal(await bring())).toEqual([500, 'damaged']);
    const list = async () => ReviewFileList.parse(await (await ask('GET')).json());
    const { entries, damaged } = await list();
    expect([entries.length, damaged]).toEqual([MAX_REVIEW_FILES - 1, [ID]]);
    // Each time the log is told, by the name of the file and without a word of what is in it.
    expect(failed.mock.calls.map(([error, context]) => [context, error.message])).toEqual(
      ['GET', 'GET', 'PUT', 'POST', 'GET'].map((method) => [
        `review ${method}`,
        expect.stringContaining(`review/${ID} `),
      ]),
    );
    expect(JSON.stringify(failed.mock.calls.map(([error]) => error.message))).not.toContain('line');
    // The way out: it is set aside, which the answer says, and its place is free.
    const aside = await ask('DELETE', `/${ID}`);
    expect(aside.status).toBe(200);
    const { setAside } = ReviewSetAside.parse(await aside.json());
    expect(existsSync(join(store.dataDir, setAside, 'labels.jsonl'))).toBe(true);
    expect(failed.mock.lastCall?.[0].message).toContain(setAside);
    expect((await list()).damaged).toEqual([]);
    expect((await bring(reviewFile([], 'one more'))).status).toBe(201);
  });

  it('tell a question held back from a missing one in nothing', async () => {
    const said = (['log', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    await bring();
    const answers = async (question: string, unit: string) => {
      const res = await put(question, unit, 'yes');
      return [res.status, [...res.headers], await res.text()];
    };
    for (const [question, unit] of [
      ['price', 'p1-l1-o'],
      ['headline', 'p1'],
    ] as const) {
      const held = await answers(question, unit);
      expect(held[0]).toBe(404);
      expect(held).toEqual(await answers(question, 'nothing'));
    }
    expect(failed).not.toHaveBeenCalled();
    for (const spy of said) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('answer in words when the store throws, and never as if it had been done', async () => {
    await bring();
    const throwing = (name: 'list' | 'sheet' | 'export' | 'save' | 'import' | 'remove') =>
      vi.spyOn(ReviewStore.prototype, name).mockImplementationOnce(() => {
        throw new RangeError('Too deep.');
      });
    const words = {
      failed: 'The server could not do this. Try again.',
      not_saved: 'This was not saved. Try again.',
    };
    for (const [name, method, code, run] of [
      ['list', 'GET', 'failed', () => ask('GET')],
      ['sheet', 'GET', 'failed', () => ask('GET', `/${ID}`)],
      ['export', 'GET', 'failed', () => ask('GET', `/${ID}/export`)],
      ['save', 'PUT', 'not_saved', () => put('relation', 'p1-l1', 'exact')],
      ['import', 'POST', 'not_saved', () => bring()],
      ['remove', 'DELETE', 'failed', () => ask('DELETE', `/${ID}`)],
    ] as const) {
      const spy = throwing(name);
      failed.mockClear();
      const res = await run();
      expect(res.headers.get('content-disposition')).toBeNull();
      // The browser is told none of the error's own words.
      const body = { error: { code, message: words[code] } };
      expect([name, res.status, await res.json()]).toEqual([name, 500, body]);
      // The log is told what failed, and nothing of what was sent.
      expect(failed).toHaveBeenCalledExactlyOnceWith(
        new RangeError('Too deep.'),
        `review ${method}`,
      );
      spy.mockRestore();
    }
  });
});

describe('the guard in front of them', () => {
  const ROUTES: readonly (readonly [method: string, path: string, body?: unknown])[] = [
    ['POST', '', { reviewerId: 'l1', file: reviewFile([], 'another') }],
    ['GET', ''],
    ['GET', '/:id'],
    ['PUT', '/:id/labels', save('relation', 'p1-l1', 'exact')],
    ['GET', '/:id/export?unfinished=true'],
    ['DELETE', '/:id'],
  ];

  it('is tested for every route there is', () => {
    const mounted = app.routes.filter((r) => r.method !== 'ALL' && r.path.includes('review'));
    expect(mounted.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      ROUTES.map(([method, path]) => `${method} ${FILES}${path.replace(/\?.*/, '')}`).sort(),
    );
  });

  it.each(ROUTES.map((route) => ({ name: `${route[0]} ${route[1]}`, route })))(
    'lets no stranger to $name',
    async ({ route: [method, pattern, body] }) => {
      await bring();
      const held = JSON.stringify(store.open().list());
      const to = (options: CallOptions) =>
        call(app, `${FILES}${pattern.replace(':id', ID)}`, { method, body, ...options });
      const refused = async (options: CallOptions, status: number, code: string) => {
        const res = await to(options);
        expect(res.status).toBe(status);
        expect(await res.json()).toMatchObject({ error: { code } });
        expect(JSON.stringify(store.open().list())).toBe(held);
        expect(log()).toBe('');
      };
      await refused({}, 401, 'unauthenticated');
      await refused({ cookie: 'x'.repeat(43) }, 401, 'unauthenticated');
      // The app has no CSRF token: a request must say that it is the app's own page that sends it, and
      // one that changes something carries a type or a header that a form cannot send.
      const other = 'https://other.example';
      await refused({ cookie, headers: { Origin: other } }, 403, 'forbidden');
      await refused({ cookie, headers: { Origin: 'null' } }, 403, 'forbidden');
      const site = { Origin: '', 'Sec-Fetch-Site': 'cross-site' };
      await refused({ cookie, headers: site }, 403, 'forbidden');
      if (method !== 'GET') {
        await refused({ cookie, headers: { Origin: '' } }, 403, 'forbidden');
        const form = { 'Content-Type': 'text/plain' };
        await refused({ cookie, headers: form }, 403, 'forbidden');
      }
      expect((await to({ cookie })).ok).toBe(true);
    },
  );
});

describe('a write the disk refuses', () => {
  it('is an import that is not there, and works when tried again', async () => {
    disk.full = true;
    expect(await refusal(await bring())).toEqual([500, 'not_saved']);
    expect(failed).toHaveBeenCalledExactlyOnceWith(new Error('ENOSPC'), 'review POST');
    expect(await (await ask('GET')).json()).toEqual({ entries: [], damaged: [], unreadable: [] });
    expect((await ask('GET', `/${ID}`)).status).toBe(404);
    disk.full = false;
    expect((await bring()).status).toBe(201);
    expect(readdirSync(join(store.dataDir, 'review'))).toEqual([ID]);
  });

  it('is an answer that is not stored, and works when tried again', async () => {
    await bring();
    await put('relation', 'p1-l1', 'exact');
    const before = log();
    disk.full = true;
    expect(await refusal(await put('relation', 'p1-l2', 'variant'))).toEqual([500, 'not_saved']);
    expect(failed).toHaveBeenCalledExactlyOnceWith(new Error('ENOSPC'), 'review PUT');
    disk.full = false;
    expect(log()).toBe(before);
    const { progress } = ReviewSheet.parse(await (await ask('GET', `/${ID}`)).json());
    expect(progress.relations.answered).toBe(1);
    expect((await put('relation', 'p1-l2', 'variant')).status).toBe(200);
    expect(log().split('\n')).toHaveLength(3);
  });
});

describe('a disk that fails for a moment', () => {
  it('is no reason to call a file damaged, or to set its answers aside', async () => {
    await bring();
    await put('relation', 'p1-l1', 'exact');
    const before = log();
    for (const [method, path, code, body] of [
      ['GET', `/${ID}`, 'failed'],
      ['GET', `/${ID}/export?unfinished=true`, 'failed'],
      ['DELETE', `/${ID}`, 'failed'],
      ['PUT', `/${ID}/labels`, 'not_saved', save('relation', 'p1-l2', 'exact')],
    ] as const) {
      failed.mockClear();
      disk.reads = 0;
      const res = await ask(method, path, body);
      disk.mend();
      expect([method, path, ...(await refusal(res))]).toEqual([method, path, 500, code]);
      expect(failed).toHaveBeenCalledExactlyOnceWith(new Error('EMFILE'), `review ${method}`);
    }
    expect(readdirSync(join(store.dataDir, 'review'))).toEqual([ID]);
    expect(log()).toBe(before);
    expect(await refusal(await ask('DELETE', `/${ID}`))).toEqual([409, 'conflict']);
  });

  it('leaves the list as it is without the file it does not give, and names that one', async () => {
    const other = reviewFile([pair('q1')], 'other');
    await bring(other);
    const list = async () => {
      const res = await ask('GET');
      expect(res.status).toBe(200);
      return ReviewFileList.parse(await res.json());
    };
    const alone = await list();
    expect(alone).toMatchObject({ entries: [{ id: other.fingerprint.slice(0, 16) }] });
    expect(alone.unreadable).toEqual([]);

    // Files that have nothing in common but their name: what is said of each is the same.
    const labelled = reviewFile([pair('p1', [listing('l1', [], false)])]);
    labelled.review = {
      ...labelled.review,
      reviewerId: 'l1',
      reviewedAt: '2026-12-02T09:00:00.000Z',
    };
    for (const p of labelled.products) p.label.note = 'a note';
    for (const file of [reviewFile(), labelled]) {
      await bring(file);
      const before = log();
      failed.mockClear();
      disk.bad = ID;
      expect(await list()).toEqual({
        ...alone,
        unreadable: [{ id: ID, message: 'This file could not be read just now. Try again.' }],
      });
      disk.mend();
      expect(failed).toHaveBeenCalledExactlyOnceWith(new Error('EIO'), 'review GET');
      expect([(await list()).entries.length, log()]).toEqual([2, before]);
      rmSync(store.dirOf(ID), { recursive: true });
    }
  });

  it('may leave an answer it could not take back, and the reply does not deny it', async () => {
    await bring();
    disk.full = true;
    disk.cuts = 1;
    const res = await put('relation', 'p1-l1', 'exact');
    disk.mend();
    const message = 'This may not have been saved. Look at what is stored before you go on.';
    expect([res.status, await res.json()]).toEqual([
      500,
      { error: { code: 'not_saved', message } },
    ]);
    expect(failed.mock.lastCall?.[0].message).toMatch(/ENOSPC.*EIO/);
    const { pairs } = ReviewSheet.parse(await (await ask('GET', `/${ID}`)).json());
    expect(pairs[0]?.listings.find((l) => l.id === 'p1-l1')?.relation).toBe('exact');
  });
});

describe('what a request or a file can name', () => {
  it('is a file by its 16 hex digits, and nothing else', async () => {
    await bring();
    const missing = await (await ask('GET', '/0123456789abcdef')).text();
    for (const id of [
      ID.toUpperCase(),
      `${ID}0`,
      ID.slice(1),
      '..',
      '%2e%2e',
      `..%2Freview%2F${ID}`,
      `.%2F${ID}`,
      `${ID}%2F`,
      `${ID}%00`,
      `${ID}%0A`,
      `.importing-${ID}`,
    ]) {
      const asked = [
        await ask('GET', `/${id}`),
        await ask('GET', `/${id}/export`),
        await ask('PUT', `/${id}/labels`, save('relation', 'p1-l1', 'exact')),
        await ask('DELETE', `/${id}`),
      ];
      for (const res of asked) expect(res.status, id).toBe(404);
      // Unless the address is another one for the router, the words are those of a missing file.
      if (id !== '..' && id !== '%2e%2e') expect(await asked[0]?.text(), id).toBe(missing);
    }
    expect(readdirSync(join(store.dataDir, 'review'))).toEqual([ID]);
    expect(log()).toBe('');
  });

  it('never makes a header, a name on disk or a script of what the file says', async () => {
    const text = '"; filename=x.html\r\nX-Shop: 1 ../../../x <script>alert(1)</script> \u202e';
    const file = reviewFile([
      pair('p1', [{ ...listing('l1', [offer('o1')]), title: text, store: text, url: text }]),
    ]);
    (file as Record<string, unknown>)[text] = text;
    await bring(file);
    await put('listing_note', 'l1', text);
    const plain = async () => {
      const answers = [
        await ask('GET'),
        await ask('GET', `/${ID}`),
        await put('listing_note', 'l1', text, text),
        await put('listing_note', 'l1', 'other', 'stale'),
        await ask('GET', `/${ID}/export?unfinished=true`),
      ];
      return answers.map((res) => [res.status, Object.fromEntries(res.headers)]);
    };
    const json = { 'content-type': 'application/json' };
    expect(await plain()).toEqual([
      [200, json],
      [200, json],
      [200, json],
      [409, json],
      [
        200,
        {
          ...json,
          'cache-control': 'no-store',
          'content-disposition': 'attachment; filename="review.json"',
          'x-content-type-options': 'nosniff',
        },
      ],
    ]);
    const root = join(store.dataDir, 'review');
    expect(readdirSync(root, { recursive: true }).sort()).toEqual([
      ID,
      join(ID, 'file.json'),
      join(ID, 'labels.jsonl'),
    ]);
    expect(await exported()).toMatchObject({ [text]: text });
  });
});

describe('two tabs', () => {
  it('hear of each other: a stale answer is refused with what is stored', async () => {
    await bring();
    await put('relation', 'p1-l1', 'exact');
    const late = await put('relation', 'p1-l1', 'variant');
    expect(late.status).toBe(409);
    const { error, saved } = ReviewApiError.parse(await late.json());
    expect(error.code).toBe('conflict');
    expect(saved?.pair.listings.find((l) => l.id === 'p1-l1')?.relation).toBe('exact');
    // Having seen it, the second tab can replace it.
    expect((await put('relation', 'p1-l1', 'variant', 'exact')).status).toBe(200);
  });

  it('lose no answer and mix none up when both save at once', async () => {
    const units = Array.from({ length: 6 }, (_, i) => `l${i}`);
    await bring(
      reviewFile([
        pair(
          'p1',
          units.map((l) => listing(l)),
        ),
      ]),
    );
    // Each tab goes through the listings from its own end.
    const values = { one: 'exact', two: 'variant' };
    const tab = async (value: string, order: readonly string[]) => {
      const taken: (readonly [string, string])[] = [];
      for (const unit of order) {
        const res = await put('relation', unit, value);
        if (res.status === 200) taken.push([unit, value]);
        else expect(res.status).toBe(409);
      }
      return taken;
    };
    const [one, two] = await Promise.all([
      tab(values.one, units),
      tab(values.two, [...units].reverse()),
    ]);
    expect(one.length).toBeGreaterThan(0);
    expect(two.length).toBeGreaterThan(0);
    const labels = (await exported()).products[0]?.listings.map((l) => [l.id, l.label.relation]);
    expect(labels).toEqual([...one, ...two].sort());
    // The same question at the same moment: one is taken, the other hears of it.
    const both = await Promise.all([
      put('pair_note', 'p1', 'from one'),
      put('pair_note', 'p1', 'from two'),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const kept = both[0]?.status === 200 ? 'from one' : 'from two';
    expect((await exported()).products[0]?.label.note).toBe(kept);
  });
});
