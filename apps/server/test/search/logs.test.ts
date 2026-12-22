// Fix round 1 of P2-6a2, finding 8: a log record of the search path carries an event code, ids,
// and an error's class name or a fixed code; never a message, a URL, a title or any page or
// provider text. So does a crashed run's stored detail. Every failure path below is run, and every
// record it logged is walked.
import type { CatalogSource } from '@agentic-dasher/sources';
import { afterEach, describe, expect, it } from 'vitest';
import { errorName } from '../../src/search/log.ts';
import type { SearchLogRecord } from '../../src/search/types.ts';
import { hits, SEC, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const LEAK = 'https://leak.example.ca/products/secret-title-from-a-page';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;

/** Every string anywhere in a record, with where it is. */
function strings(value: unknown, path = ''): [string, string][] {
  if (typeof value === 'string') return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => strings(v, `${path}[${i}]`));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([k, v]) => strings(v, `${path}.${k}`));
  }
  return [];
}

function expectClean(records: readonly SearchLogRecord[]): void {
  for (const r of records) {
    for (const [where, text] of strings(r)) {
      const at = `${r.event}${where}: ${text.slice(0, 80)}`;
      expect(text.length, at).toBeLessThanOrEqual(64);
      expect(text, at).not.toContain('://');
      expect(text, at).not.toContain('/products/');
      expect(text, at).not.toContain('secret');
    }
  }
}

describe('the log records of the search path (fix round 1, finding 8)', () => {
  let w: World;
  afterEach(() => w.dispose());
  const all: SearchLogRecord[] = [];

  async function run(setUp: (w: World) => Parameters<World['build']>[0], input = 'Widget Pro') {
    w = new World();
    const svc = w.build(setUp(w));
    const started = svc.start({ input, origin: 'user' });
    if (!started.ok) throw new Error(`not started: ${started.code}`);
    await w.finish(started.searchRunId, 40 * 60 * SEC);
    all.push(...w.logs);
    return started.searchRunId;
  }

  it('carry codes, ids and class names only, on every failure path', async () => {
    // An error of a class with that name, whose message and own `name` carry page text.
    const boom = (name: string) => {
      const Named = { [name]: class extends Error {} }[name] as new (m: string) => Error;
      const e = new Named(`${LEAK} said: ${'x'.repeat(100)}`);
      e.name = LEAK;
      return e;
    };
    // The reader throws; a web hit's engine never reported; the directory search throws.
    await run((w) => {
      w.webAnswers.set('Widget Pro', {
        outcome: { hits: [...hits(ENGINE, page('t')), ...hits('searxng:bing', LEAK)] },
      });
      w.reads.set(page('t'), [{ throws: true }]);
      w.directoryStores = [{ storeId: 3, host: 'dir.example.ca', marketPrefix: '' }];
      return {
        directory: {
          stores: () => w.directoryStores,
          search: async () => {
            throw boom('DirectoryError');
          },
        },
      };
    });
    w.dispose();
    // The web search and the Catalog throw; the model steps throw.
    await run((w) => {
      const real = w.catalog();
      const source = {
        search: async () => {
          throw boom('CatalogError');
        },
      } as unknown as CatalogSource;
      return {
        catalog: { source, issuer: real.issuer },
        webSearch: {
          search: async () => {
            throw boom('WebError');
          },
        },
        models: {
          interpret: async () => {
            throw boom('InterpretError');
          },
        },
      };
    });
    w.dispose();
    // The Catalog's ticket is refused.
    await run((w) => {
      const real = w.catalog();
      return {
        catalog: {
          source: real.source,
          issuer: {
            issue: () => {
              throw boom('TicketError');
            },
          },
        },
      };
    });
    w.dispose();
    // The judge and the summary throw.
    await run((w) => {
      w.webAnswers.set('Acme ZX100', {
        outcome: { hits: hits(ENGINE, 'https://b.example.ca/products/acme-zx100-case') },
      });
      w.reads.set('https://b.example.ca/products/acme-zx100-case', [
        {
          read: {
            title: 'Case for Acme ZX100',
            identifiers: { brand: 'Acme', mpn: 'ZX100', gtin: null, sku: null, externalId: null },
            sticker: 900,
          },
        },
      ]);
      return {
        models: {
          judge: async () => {
            throw boom('JudgeError');
          },
          summarise: async () => {
            throw boom('SummaryError');
          },
        },
      };
    }, 'Acme ZX100');
    w.dispose();
    // The database refuses writes while a read is saved and its events are written, and the end.
    w = new World();
    w.webAnswers.set('Widget Pro', { delayMs: 2 * SEC, outcome: { hits: hits(ENGINE, LEAK) } });
    w.reads.set(LEAK, [{ read: { title: 'secret title', sticker: 1_000 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(SEC);
    w.readOnly(true);
    await w.advance(40 * 60 * SEC);
    // Held for as long as the process lives: stop's last attempt fails, and says which run.
    await svc.stop();
    svc.recover();
    w.readOnly(false);
    all.push(...w.logs);
    w.dispose();
    // A crash, whose stored detail is a fixed sentence and the error's class name.
    const id = await run(() => ({
      models: {
        get interpret(): never {
          throw boom('DiskError');
        },
      },
    }));
    const result = w.run(id)?.result as { kind: string; detail: string };
    expect(result.kind).toBe('failed');
    expect(result.detail).toContain('DiskError');
    expect(result.detail).not.toContain('leak');
    expect(result.detail).not.toContain('x'.repeat(10));
    all.push(...w.logs);
    w.dispose();
    // The directory's store list throws.
    await run(() => ({
      directory: {
        stores: () => {
          throw boom('ListError');
        },
        search: async () => ({ state: 'skipped' }),
      },
    }));
    w.dispose();
    // A model's intent refused; a store the directory names that a read also reaches.
    await run((w) => {
      w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('s')) } });
      w.reads.set(page('s'), [{ read: { title: 'secret title', sticker: 1_000 } }]);
      w.directoryStores = [{ storeId: 77, host: 's.example.ca', marketPrefix: '' }];
      w.directoryAnswers.set('s.example.ca', { report: { state: 'skipped' } });
      return { models: { interpret: async () => ({ not: 'a plan' }) as never } };
    });
    w.dispose();
    // Every block refused for good: the end is written alone and the events are given up.
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, LEAK) } });
    w.exec(`CREATE TEMP TRIGGER refuse_blocks BEFORE INSERT ON search_event
      WHEN NEW.event <> 'end' BEGIN SELECT RAISE(ABORT, 'refused at ${LEAK}'); END`);
    const refused = w.build().start({ input: 'Widget Pro', origin: 'user' });
    if (!refused.ok) throw new Error('not started');
    await w.finish(refused.searchRunId);
    // A start the database refuses to save.
    w.readOnly(true);
    expect(w.build().start({ input: 'Widget Pro', origin: 'user' })).toMatchObject({
      code: 'storage_failed',
    });
    w.readOnly(false);

    all.push(...w.logs);
    const events = new Set(all.map((r) => r.event));
    for (const event of [
      'interpret_refused',
      'search_events_given_up',
      'search_end_retry',
      'search_not_saved',
      'reader_error',
      'hits_unreported_engine',
      'store_search_failed',
      'directory_failed',
      'web_search_failed',
      'catalog_failed',
      'interpret_failed',
      'catalog_ticket_refused',
      'judge_failed',
      'summarise_failed',
      'read_not_saved',
      'search_event_write_failed',
      'search_not_ended',
      'search_recover_failed',
      'search_crashed',
    ]) {
      expect(events, event).toContain(event);
    }
    expectClean(all);
  }, 60_000);
});

describe('errorName (fix round 2)', () => {
  it("is the error's constructor's own name, never an instance's `name`", () => {
    class ShopError extends Error {}
    const e = new ShopError('https://shop.example.ca/products/x');
    e.name = 'https://shop.example.ca/products/secret';
    expect(errorName(e)).toBe('ShopError');
    const plain = new Error('m');
    plain.name = 'LooksLikeAnIdentifier';
    expect(errorName(plain)).toBe('Error');
    expect(errorName(new TypeError('m'))).toBe('TypeError');
  });

  it('is Error for a constructor name that is not an identifier of at most 64 characters', () => {
    const long = 'A'.repeat(65);
    const Long = { [long]: class extends Error {} }[long] as new () => Error;
    expect(errorName(new Long())).toBe('Error');
    const odd = 'not an identifier';
    const Odd = { [odd]: class extends Error {} }[odd] as new () => Error;
    expect(errorName(new Odd())).toBe('Error');
  });

  it('is NonError for anything thrown that is not an Error', () => {
    for (const thrown of ['https://leak.example.ca/', 42, null, undefined, { name: 'Fake' }]) {
      expect(errorName(thrown)).toBe('NonError');
    }
  });
});
