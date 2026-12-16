// Recorded-style progress-stream messages for the board's tests: what GET /api/search/:id/events
// sends (`id:` the seq, `event:` the kind, `data:` the payload without them), shaped as the
// pipeline writes them (apps/server/src/search/pipeline.ts).
import type { CoverageRecord } from '@agentic-dasher/shared';
import type { SseMessage } from './live.ts';

export const intent = {
  kind: 'exact',
  name: 'Sony WH-1000XM5 headphones',
  brand: 'Sony',
  model: 'WH-1000XM5',
  mustHave: [],
  substitutes: [],
  conditions: ['new'],
  packQuantity: null,
  fulfilment: ['delivery'],
  gtin: null,
  mpn: null,
  currency: 'CAD',
  location: { country: 'CA', postalCode: null },
  budget: null,
} as const;

export const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
export const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' as const });

export const plan = {
  type: 'plan',
  mode: 'fast',
  intent,
  queries: ['Sony WH-1000XM5', 'Sony WH-1000XM5 Canada'],
};

export const reading = (host: string, path = '/p/1') => ({
  type: 'store_read',
  state: 'reading',
  host,
  storeId: null,
  url: `https://${host}${path}`,
  observationId: null,
  price: null,
  wallVendor: null,
});

export const pricedOps = (storeId: number, observationId: number, amountMinor: number) => [
  { op: 'replace', path: '/state', value: 'priced' },
  { op: 'replace', path: '/storeId', value: storeId },
  { op: 'replace', path: '/observationId', value: observationId },
  { op: 'replace', path: '/price', value: cad(amountMinor) },
  { op: 'replace', path: '/wallVendor', value: null },
];

export const candidate = (
  listingId: number,
  host: string,
  amountMinor: number,
  extra: Record<string, unknown> = {},
) => ({
  type: 'candidate',
  listingId,
  storeId: listingId + 100,
  host,
  url: `https://${host}/p/${listingId}`,
  title: `Sony WH-1000XM5 <b>Black</b> #${listingId}`,
  condition: 'new',
  trustTier: 'known',
  observation: {
    id: listingId + 9000,
    observedAt: '2026-12-16T10:00:00.000Z',
    itemPrice: cad(amountMinor),
    landed: null,
    taxIncluded: false,
    readPath: 'json_ld',
    rung: 'http',
  },
  ...extra,
});

export const verdict = (listingId: number, group: string | null, deal: unknown = null) => ({
  type: 'verdict',
  listingId,
  relation: group === 'exact' ? 'exact' : 'unknown',
  decidedBy: 'rules',
  group,
  deal,
  shareAtOrBelow90dBp: null,
});

export const storeSource = (host: string, over: Record<string, unknown> = {}) => ({
  kind: 'store',
  host,
  storeId: null,
  enabled: true,
  attempted: true,
  completed: true,
  walled: false,
  timedOut: false,
  foundUnverified: 0,
  verified: 1,
  ...over,
});

export const coverageRecord = {
  sources: [
    storeSource('www.bestbuy.ca'),
    storeSource('shop.example.ca', { completed: false, walled: true, verified: 0 }),
    storeSource('slow.example.ca', { completed: false, timedOut: true, verified: 0 }),
    storeSource('cap.example.ca', { attempted: false, completed: false, verified: 0 }),
    storeSource('dull.example.ca', { foundUnverified: 2, verified: 0 }),
    {
      kind: 'web_search',
      engine: 'web-search',
      enabled: true,
      attempted: true,
      completed: false,
      walled: false,
      timedOut: true,
      foundUnverified: 0,
      verified: 0,
    },
  ],
} as CoverageRecord;

/** One SSE message as the browser hands it over. */
export function message(seq: number, event: string, payload: unknown): SseMessage {
  return { event, id: String(seq), data: JSON.stringify(payload) };
}

/** A whole run's log, in order: the plan, two reads, a candidate, its verdict, the end. */
export function wholeLog(): SseMessage[] {
  return [
    message(1, 'block', { blockId: 1, block: plan }),
    message(2, 'block', { blockId: 2, block: reading('www.bestbuy.ca') }),
    message(3, 'block', { blockId: 3, block: reading('shop.example.ca') }),
    message(4, 'patch', { blockId: 2, ops: pricedOps(4, 9033, 39_999) }),
    message(5, 'block', { blockId: 4, block: candidate(33, 'www.bestbuy.ca', 39_999) }),
    message(6, 'patch', {
      blockId: 3,
      ops: [
        { op: 'replace', path: '/state', value: 'walled' },
        { op: 'replace', path: '/wallVendor', value: 'cloudflare' },
      ],
    }),
    message(7, 'block', { blockId: 5, block: verdict(33, 'exact') }),
    message(8, 'block', { blockId: 6, block: { type: 'coverage', coverage: coverageRecord } }),
    message(9, 'end', { status: 'completed', coverage: coverageRecord }),
  ];
}
