// P2-8b2a-f2 on generated histories: searches, sweeps' reads and replies in a random order. Each
// figure a reply shows is one the tool results of its run held, worked out here from the JSON the
// model was sent, and it is the same after everything that comes later.
import type { ChatPriced, ChatSegment } from '@agentic-dasher/shared';
import { afterEach, expect, it } from 'vitest';
import { SEC } from '../search/harness.ts';
import { A, urlOf } from './harness.ts';
import { asks, lastReply, says, Talk } from './run-harness.ts';

const HOSTS = ['a', 'b', 'c', 'd'] as const;
const TITLES = ['Widget Pro', 'Case for Widget Pro', 'Widget Pro for parts', 'Widget Pro Max'];

let t: Talk | undefined;
afterEach(() => t?.dispose());

/** A small generator with a seed, so a failure can be run again. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, pick: <T>(of: readonly T[]): T => of[below(of.length)] as T };
}

interface Seen {
  readonly amount: number | null;
  readonly at: string | null;
}
/** What a run's results showed of a listing: by a search's row, and by a watch. */
function seenOf(results: readonly unknown[], listing: number): { search?: Seen; watch?: Seen } {
  const seen: { search?: Seen; watch?: Seen } = {};
  // biome-ignore lint/suspicious/noExplicitAny: parsed tool results
  for (const r of results as any[]) {
    // biome-ignore lint/suspicious/noExplicitAny: as above
    const of = (x: any): Seen => ({ amount: x.price.amount_minor, at: x.price_read_at });
    if (r.listing_id === listing && 'last_search' in r) {
      if (r.last_search !== null) seen.search = of(r.last_search);
      for (const w of r.watches) seen.watch = of(w);
    }
    for (const w of r.watches ?? []) {
      const first = w.first_tracked_listing;
      if (first?.listing_id === listing) seen.watch = of(first);
    }
  }
  return seen;
}

const readsOf = (segments: readonly ChatSegment[]) =>
  segments.flatMap((s): (ChatPriced | null)[] =>
    s.kind === 'price' ? [s] : s.kind === 'headline' ? [s.offer] : [],
  );

it.each([11, 23, 47, 101, 211])(
  'seed %i',
  async (seed) => {
    t = new Talk();
    const talk = t;
    const { below, pick } = random(seed);
    const id = await talk.open();
    const known = () => HOSTS.filter((h) => searchedHosts.has(h));
    const searchedHosts = new Set<string>();
    const searches: number[] = [];
    const kept: { readonly at: number; readonly segments: readonly ChatSegment[] }[] = [];

    async function search() {
      const hosts = HOSTS.filter(() => below(2) === 0);
      if (hosts.length === 0) return;
      const query = pick(['Widget Pro', 'Case for Widget Pro']);
      const pages = hosts.map((h) => {
        const read = {
          ...{ title: pick(TITLES), sticker: 1_000 + below(99_000) },
          availability: pick(['in', 'out', 'unknown'] as const),
          condition: pick(['new', 'used_good'] as const),
        };
        return [urlOf(h), { read }] as const;
      });
      talk.script(query, Object.fromEntries(pages));
      const started = talk.search.start({ input: query, profileId: A, origin: 'user' });
      if (!started.ok) throw new Error(started.code);
      await talk.world.finish(started.searchRunId);
      searches.push(started.searchRunId);
      for (const h of hosts) searchedHosts.add(h);
    }
    async function sweep() {
      const host = pick(known());
      const { created, watch } = talk.watches.create(A, { input: urlOf(host) });
      if (created) await talk.watches.runLookup(watch.id);
      const effective = 1_000 + below(99_000);
      talk.swept(talk.listing(urlOf(host)).id, { effective, availability: pick(['in', 'out']) });
    }
    async function reply() {
      const ids = known().map((h) => talk.listing(urlOf(h)).id);
      const looks = ids.map((listing_id) => ['get_listing', { listing_id }] as const);
      const list = ['list_watches', {}] as const;
      // What names every id; then sometimes the watch list, before it or after.
      const calls = pick([looks, [list, ...looks], [...looks, list]]);
      const from = talk.requests.length;
      const text = ids.map((l) => `{price:${l}}`).join(' ');
      const view = await talk.ask(id, 'prices?', asks(calls), says(text));
      const { segments } = lastReply(view);
      const results = talk.results(from + 1);
      for (const [i, segment] of readsOf(segments).entries()) {
        const { search: s, watch: w } = seenOf(results, ids[i] as number);
        const watched = w !== undefined && w.amount !== null;
        const newer = s !== undefined && s.amount !== null && (s.at ?? '') > (w?.at ?? '');
        const expected = watched && !newer ? w : s;
        expect(segment?.read?.price?.amountMinor ?? null).toBe(expected?.amount ?? null);
        if (expected?.amount) expect(segment?.read?.readAt).toBe(expected.at);
      }
      kept.push({ at: view.messages.length - 1, segments });
    }

    await search();
    while (searches.length === 0) await search();
    for (let i = 0; i < 24; i++) {
      await pick([search, sweep, reply, reply])();
      await talk.world.advance((1 + below(5)) * 60 * SEC);
    }
    expect(kept.length).toBeGreaterThan(4);
    const { messages } = await talk.read(id);
    for (const { at, segments } of kept) {
      const now = messages[at];
      expect(now?.author === 'assistant' && now.segments).toEqual(segments);
    }
  },
  60_000,
);
