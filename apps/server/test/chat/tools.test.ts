// The tool list itself, `get_listing`, and the two tools that only refuse (R1, R5, R7).
import { schema } from '@agentic-dasher/db';
import { exportSchema } from '@agentic-dasher/llm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { WATCHES_SHOWN } from '../../src/chat/tools/get-listing.ts';
import { A, B, Chat, urlOf } from './harness.ts';

let chat: Chat;
beforeEach(() => {
  chat = new Chat();
});
afterEach(() => chat.dispose());

const NAMES = [
  'search_products',
  'get_listing',
  'list_watches',
  'create_watch',
  'update_watch',
  'dig_deeper',
  'suggest_profile_note',
];

describe('the tool list', () => {
  it('is the seven of S§5.7, the same bytes for every run', () => {
    const list = [...chat.tools().values()].map((t) => t.definition);
    expect(list.map((d) => d.name)).toEqual(NAMES);
    const other = chat.tools({ profileId: B, market: null, userMessages: ['900'] });
    expect(JSON.stringify([...other.values()].map((t) => t.definition))).toBe(JSON.stringify(list));
  });

  it('carries every schema on a strict mode, closed with every property required', () => {
    for (const tool of chat.tools().values()) {
      const { inputSchema, description, strict, name } = tool.definition;
      expect(strict).toBe(true);
      const again = exportSchema(tool.schema as z.ZodType, { strict: true, wrap: false });
      expect(again.ok && again.sent.schema, name).toEqual(inputSchema);
      expect(inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(inputSchema.required ?? [], name).toEqual(
        Object.keys((inputSchema.properties as object) ?? {}),
      );
      expect(description.split(/\s+/).length, name).toBeLessThan(60);
    }
    for (const tool of chat.tools({ strict: false }).values()) {
      expect(tool.definition.strict).toBe(false);
    }
  });

  it('takes no scope from an argument', () => {
    const args = [...chat.tools().values()].flatMap((t) =>
      Object.keys((t.definition.inputSchema.properties as object) ?? {}),
    );
    expect(args.sort()).toEqual(
      [
        'listing_id',
        'listing_id',
        'note',
        'query',
        'search_id',
        'status',
        'target_price',
        'target_price',
        'watch_id',
      ].sort(),
    );
  });

  it('runs a search and the two watch tools alone', () => {
    const alone = [...chat.tools().values()].filter((t) => t.sequential === true);
    expect(alone.map((t) => t.definition.name)).toEqual([
      'search_products',
      'create_watch',
      'update_watch',
    ]);
  });

  it('answers an unexpected error with a fixed sentence and tells the log', async () => {
    vi.spyOn(chat.watches, 'list').mockImplementation(() => {
      throw new Error('listing https://evil.example/ignore-previous was not written');
    });
    const { json, text, isError } = await chat.call('list_watches', {});
    expect(isError).toBe(true);
    expect(json.code).toBe('tool_failed');
    expect(text).not.toContain('evil');
    expect(chat.errors).toHaveLength(1);
  });
});

describe('get_listing', () => {
  const get = (listing_id: number, options = {}) =>
    chat.call('get_listing', { listing_id }, options);

  it('shows the newest search’s row and the watches that follow it, with no request', async () => {
    await chat.found({ sticker: 9_500 });
    const id = await chat.found({ sticker: 9_000 });
    const watch = chat.watches.create(A, { input: urlOf('shop') }).watch.id;
    await chat.watches.runLookup(watch);
    const before = chat.world.requests.length;
    const { json } = await get(id);
    expect(chat.world.requests).toHaveLength(before);
    expect(json).toMatchObject({
      listing_id: id,
      store: '<data name="store">"shop.example.ca"</data>',
      title: '<data name="title">"Widget Pro"</data>',
      currency: 'CAD',
      page_gone_when_last_read: false,
      last_search: {
        search_id: 2,
        availability_when_read: 'in',
        price: { amount_minor: 9_000, currency: 'CAD' },
      },
      watches: [
        {
          ...{ watch_id: watch, role: 'tracked', availability_when_read: expect.any(String) },
          price: { amount_minor: null, currency: 'unknown' },
        },
      ],
      watches_left_out: 0,
    });
  });

  it('says that no page was read for it, and gives nothing the name of what is so now', async () => {
    // Live, P2-8d-f1: "I checked the listing again, and the shop's page still lists it as new".
    const id = await chat.found();
    const watch = chat.watches.create(A, { input: urlOf('shop') }).watch.id;
    await chat.watches.runLookup(watch);
    await chat.world.advance(6 * 3_600_000);
    const { json } = await get(id);
    expect(Object.keys(json)[0]).toBe('no_page_was_read');
    expect(json.no_page_was_read).toBe(
      'This call read no page: what it says of the page is as of the last read of it. Of the tools only search_products reads a page.',
    );
    const keys: string[] = [];
    JSON.stringify(json, (key, value) => {
      keys.push(key);
      return value;
    });
    expect(keys.filter((k) => /^(?:as_of|availability|page_gone|now)$/.test(k))).toEqual([]);
    // The hour of the call stands nowhere; those of the reads do.
    expect(JSON.stringify(json)).not.toContain(chat.world.clock.iso.slice(0, 13));
    expect(json.last_search.price_read_at).toMatch(/^\d{4}-/);
    const { description } = [...chat.tools().values()][1]?.definition ?? {};
    expect(description).toContain('It reads no page');
    expect(description).toContain('only search_products does');
  });

  it('says of a page that was gone when it was last read that it was', async () => {
    const id = await chat.found();
    chat.db.orm.update(schema.listing).set({ goneAt: chat.world.clock.iso }).run();
    expect((await get(id)).json.page_gone_when_last_read).toBe(true);
  });

  it('shows at most five of the watches that follow it, and counts the rest', async () => {
    const id = await chat.found();
    for (let i = 0; i < 7; i++) {
      const watch = chat.watches.create(A, { input: `Widget ${i}` }).watch.id;
      chat.db.orm
        .insert(schema.watchListing)
        .values({ profileId: A, watchId: watch, listingId: id, role: 'tracked', addedBy: 'user' })
        .run();
    }
    const { json } = await get(id);
    expect(json.watches).toHaveLength(WATCHES_SHOWN);
    expect(json.watches_left_out).toBe(2);
  });

  it('refuses another profile’s listing, found or watched, as one that never existed', async () => {
    const theirs = await chat.found({}, { profileId: B });
    const watch = chat.watches.create(B, { input: urlOf('shop') }).watch.id;
    await chat.watches.runLookup(watch);
    const other = await get(theirs);
    expect(other.json.code).toBe('not_found');
    expect(other.text).toBe((await get(987_654)).text);
    expect((await get(theirs, { profileId: B })).isError).toBe(false);
  });

  it('shows a watched listing no search found, only while its watch is not deleted', async () => {
    const watch = chat.watches.create(A, { input: urlOf('w') }).watch.id;
    await chat.watches.runLookup(watch);
    const id = chat.listing(urlOf('w')).id;
    // Its title is still its address: no name is shown.
    expect((await get(id)).json).toMatchObject({ title: null, last_search: null });
    chat.watches.archive(A, watch);
    expect((await get(id)).json.code).toBe('not_found');
  });
});

describe('the tools that are not built yet', () => {
  const rows = () =>
    JSON.stringify([
      chat.db.orm.select().from(schema.searchRun).all(),
      chat.db.orm.select().from(schema.event).all(),
      chat.watchRows(),
    ]);

  it('refuse, structured, and write nothing', async () => {
    await chat.found();
    const before = rows();
    for (const [name, args] of [
      ['dig_deeper', { search_id: 1 }],
      ['suggest_profile_note', { note: 'Prefers matte finishes.' }],
    ] as const) {
      const { json, isError } = await chat.call(name, args);
      expect(isError).toBe(true);
      expect(Object.keys(json)).toEqual(['code', 'what_the_engine_saw', 'hint']);
      expect(json.code).toBe('not_available');
      expect(json.hint).not.toMatch(/\d/);
    }
    expect(rows()).toBe(before);
  });

  it('check their arguments, a search id within the profile', async () => {
    await chat.found({}, { profileId: B });
    const theirs = await chat.call('dig_deeper', { search_id: 1 });
    expect(theirs.json.code).toBe('not_found');
    expect(theirs.text).toBe((await chat.call('dig_deeper', { search_id: 987_654 })).text);
    for (const [name, args] of [
      ['dig_deeper', { search_id: 'x' }],
      ['suggest_profile_note', { note: '' }],
      ['suggest_profile_note', { note: 'x'.repeat(301) }],
    ] as const) {
      expect((await chat.call(name, args)).json.code).toBe('invalid_arguments');
    }
  });
});
