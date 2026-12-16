// P2-6b, a property of the stream: whatever interleaving of event writes, busy-database windows
// (the EventLog's in-memory backlog), connects with any Last-Event-ID, disconnects and reconnects,
// what one logical client received across its reconnects, concatenated, is the table's events in
// order, each once; and every other connection received exactly the table's events after its id.
import { describe, expect, it } from 'vitest';
import { World } from '../harness.ts';
import { Log, received, table } from './log.ts';
import { readAll, type SseReader } from './sse.ts';

/** mulberry32: a small seeded generator, so a failing seed can be replayed. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

async function drainSome(reader: SseReader, n: number): Promise<void> {
  for (let i = 0; i < n; i++) if ((await reader.next(1)) === 'eof') return;
}

async function scenario(seed: number): Promise<void> {
  const rand = generator(seed);
  const pick = (n: number) => Math.floor(rand() * n);
  const w = new World();
  try {
    const log = new Log(w);
    const limits = { paceBytes: 2_048 + pick(8_192), pageRows: 1 + pick(40) };
    let busy = false;
    let blocks = 0;
    /** The logical client: what it kept from each connection, and its open connection. */
    const kept: ReturnType<typeof received>[] = [];
    let client: SseReader | null = log.open(0, limits);
    const lastId = () => kept.flat().at(-1)?.id ?? 0;
    const others: { reader: SseReader; after: number }[] = [];

    for (let step = 0; step < 60; step++) {
      const r = rand();
      if (r < 0.3) {
        const n = 1 + pick(8);
        for (let i = 0; i < n; i++) {
          if (blocks > 0 && rand() < 0.3) {
            log.log.patch(1 + pick(blocks), [{ op: 'replace', path: '/state', value: 'no_price' }]);
          } else {
            log.blocks(1, blocks);
            blocks += 1;
          }
        }
      } else if (r < 0.4) {
        busy = !busy;
        w.readOnly(busy);
      } else if (r < 0.55) {
        await w.advance(pick(3_000));
      } else if (r < 0.75) {
        if (client !== null) await drainSome(client, 1 + pick(10));
        // Closed by the server (a stall): the client keeps what it had and reconnects later.
        if (client?.done) {
          kept.push(received(client));
          client = null;
        }
      } else if (r < 0.85) {
        if (client !== null) {
          kept.push(received(client));
          await client.cancel();
          client = null;
        } else {
          client = log.open(lastId(), limits);
        }
      } else {
        const max = w.events(log.id).at(-1)?.seq ?? 0;
        const after = pick(max + 4);
        const reader = log.open(after, limits);
        await drainSome(reader, 1 + pick(20));
        others.push({ reader, after });
        if (rand() < 0.7) await reader.cancel();
      }
    }

    // The database answers again, the backlog is written, the run ends.
    w.readOnly(false);
    await w.advance(10_000);
    log.end();
    for (let round = 0; kept.flat().at(-1)?.event !== 'end'; round++) {
      if (round > 5) throw new Error(`seed ${seed}: the client never got the end`);
      const reader: SseReader = client ?? log.open(lastId(), limits);
      client = null;
      await readAll(reader, (ms) => w.advance(ms));
      kept.push(received(reader));
    }

    const all = table(w, log.id);
    expect(all.at(-1)?.event).toBe('end');
    expect(kept.flat(), `seed ${seed}`).toEqual(all);
    for (const { reader, after } of others) {
      const got = received(reader);
      expect(got, `seed ${seed}, after ${after}`).toEqual(
        all.filter((e) => e.id > after).slice(0, got.length),
      );
    }
  } finally {
    w.dispose();
  }
}

describe('the stream, under random interleavings (property)', () => {
  it('gives one logical client every event once, in order, across its reconnects', async () => {
    for (let seed = 1; seed <= 40; seed++) await scenario(seed);
  }, 120_000);
});
