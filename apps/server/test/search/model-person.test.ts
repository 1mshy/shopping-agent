// P2-6c fix round 2: one person-verdict lookup that fails does not skip the others; one log record.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hits, World } from './harness.ts';

vi.mock('../../src/search/model/judge.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/search/model/judge.ts')>();
  return {
    ...real,
    personVerdict: (...args: Parameters<typeof real.personVerdict>) => {
      if (args[2] === 1) throw new TypeError('scripted lookup failure');
      return args[2] === 2 ? 'other_line' : real.personVerdict(...args);
    },
  };
});

const ENGINE = 'searxng:duckduckgo';
const A = 'https://a.example.ca/products/acme-zx100';
const B = 'https://b.example.ca/products/acme-zx100-case';
const C = 'https://c.example.ca/products/acme-zx100';

describe('the person-verdict lookup', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('goes on past a listing whose lookup fails, and says so once', async () => {
    w = new World();
    w.webAnswers.set('Acme ZX100', { outcome: { hits: hits(ENGINE, A, B, C) } });
    w.reads.set(A, [{ read: { title: 'Acme ZX100', sticker: 5_000 } }]);
    w.reads.set(B, [{ read: { title: 'Acme ZX100', sticker: 5_100 } }]);
    w.reads.set(C, [{ read: { title: 'Acme ZX100', sticker: 5_200 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Acme ZX100', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const verdicts = w
      .events(started.searchRunId)
      .flatMap((e) => (e.event === 'block' && e.block.type === 'verdict' ? [e.block] : []));
    expect(verdicts.find((v) => v.listingId === 2)).toMatchObject({
      relation: 'other_line',
      decidedBy: 'person',
    });
    expect(verdicts.find((v) => v.listingId === 1)).toMatchObject({ decidedBy: 'rules' });
    expect(w.logs.filter((l) => l.event === 'person_verdicts_unread')).toEqual([
      expect.objectContaining({ failed: 1, error: 'TypeError' }),
    ]);
  });
});
