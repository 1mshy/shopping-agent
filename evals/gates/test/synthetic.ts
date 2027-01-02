// Outage records as a sound drill leaves them, for the tests to break one field at a time.
import { MODEL } from '../lib/model-server.ts';
import {
  type ArmRecord,
  DROPPING_URL,
  FLAT_URL,
  HEALTH_JOB,
  PLANS,
  UNDECIDED_URL,
} from '../lib/outage.ts';
import { UNCONFIRMED } from '../lib/outage-checks.ts';

type Search = ArmRecord['searches'][number];

const EXACT_ROW = {
  host: 'www.north-audio.example',
  relation: 'exact',
  decidedBy: 'identifier',
  priceMinor: 25_000,
  label: 'Exact match (barcode or part number)',
};
const UNDECIDED_HOST = new URL(UNDECIDED_URL).host;

export const lostSearch = (when: string): Search => ({
  when,
  phase: 'outage',
  wallMs: 17_000,
  status: 'completed',
  kind: 'ranked',
  rulesOnly: true,
  modelSteps: [
    { step: 'interpret', ended: 'failed' },
    { step: 'judge', ended: 'failed' },
  ],
  rows: [
    EXACT_ROW,
    {
      host: UNDECIDED_HOST,
      relation: 'unknown',
      decidedBy: 'rules',
      priceMinor: 4_000,
      label: UNCONFIRMED,
    },
  ],
  calls: [],
});
export const judgedSearch = (when: string, phase: Search['phase']): Search => ({
  ...lostSearch(when),
  phase,
  rulesOnly: false,
  modelSteps: [],
  rows: [
    EXACT_ROW,
    {
      host: UNDECIDED_HOST,
      relation: 'accessory_or_part',
      decidedBy: 'model',
      priceMinor: 4_000,
      label: 'An accessory',
    },
  ],
});

const reads: ArmRecord['reads'] = (
  [
    ['before', 10_000],
    ['outage', 9_000],
    ['recovered', 9_000],
  ] as const
).flatMap(([phase, sticker]) =>
  [
    { url: DROPPING_URL, sticker },
    { url: FLAT_URL, sticker: 6_000 },
  ].map((r) => ({
    ...r,
    phase,
    at: '2026-12-23T15:00:00.000Z',
    currency: 'CAD',
    availability: 'in',
  })),
);

const slots = (count: number, phase: 'outage' | 'recovered'): ArmRecord['health'] =>
  Array.from({ length: count }, (_, i) => ({
    job: HEALTH_JOB,
    // 14:45 and every quarter hour after it, the recovery's from 16:45.
    startedAt: new Date(
      Date.parse(phase === 'outage' ? '2026-12-23T14:45:11.000Z' : '2026-12-23T16:45:11.000Z') +
        i * 900_000,
    ).toISOString(),
    status: 'completed',
    detail: { checked: 2, down: [], notices: 0 },
    phase,
  }));

/** A probe as the scripted server hears a sound one. */
export const PROBE = {
  keyed: true,
  body: {
    model: MODEL,
    max_tokens: 16,
    system: [{ type: 'text', text: 'You are asked whether you answer.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with one word.' }] }],
    stream: true,
    thinking: { type: 'disabled' },
  },
};

/** Every slot of a drill, with no model call by a job but `calls`. */
const jobCalls = (...calls: ArmRecord['jobCalls']): ArmRecord['jobCalls'] =>
  [
    { phase: 'before' as const, slot: 0 },
    ...Array.from({ length: 8 }, (_, i) => ({ phase: 'outage' as const, slot: i + 1 })),
    ...Array.from({ length: 2 }, (_, i) => ({ phase: 'recovered' as const, slot: i + 1 })),
  ].map(
    (at) =>
      calls.find((c) => c.phase === at.phase && c.slot === at.slot) ?? {
        ...at,
        heard: [],
        probed: [],
        open: [],
        failed: [],
        opened: [],
      },
  );

type Look = ArmRecord['breakers'][number];
/** A breaker with this many failures counted and no window, as a look finds it. */
export const counted = (failures: number): Look['before'] => ({
  failures,
  failedAt: failures === 0 ? 0 : Date.parse('2026-12-23T15:41:00.000Z'),
  openUntil: 0,
  workedAt: 0,
});
/** One look at both breakers, which the same was done to; a search makes one call to each. */
const look = (
  phase: Look['phase'],
  slot: number,
  over: Look['over'],
  before: number,
  after: number,
): Look[] =>
  [1, 2].map((endpoint) => ({
    phase,
    slot,
    over,
    calls: over === 'search' ? 1 : 0,
    endpoint,
    before: counted(before),
    after: counted(after),
  }));

export const delivery = (of: string) => ({
  of,
  channel: 'in_app',
  state: 'accepted',
  attempts: 1,
  acceptedAt: '2026-12-23T15:27:00.000Z',
});

export const control: ArmRecord = {
  plan: PLANS.control,
  clock: {
    mode: 'offset',
    offsetMsAtDown: 1,
    offsetMsAtEnd: 2,
    machineStartedAt: '2026-12-22T00:00:00.000Z',
    machineEndedAt: '2026-12-22T00:01:00.000Z',
    startedAt: '2026-12-23T12:00:00.000Z',
    downAt: '2026-12-23T14:42:00.000Z',
    upAt: '2026-12-23T16:33:20.000Z',
  },
  endpoints: [1, 2],
  searches: [
    judgedSearch('before slot 5, no. 1', 'outage'),
    judgedSearch('after the last slot', 'recovered'),
  ],
  health: [...slots(8, 'outage'), ...slots(2, 'recovered')],
  notices: [],
  reads,
  alerts: [
    {
      kind: 'price_drop',
      url: DROPPING_URL,
      at: '2026-12-23T15:27:00.000Z',
      phase: 'outage',
    },
  ],
  deliveries: [delivery('price_drop')],
  channels: ['in_app'],
  jobRuns: 140,
  failedJobRuns: [],
  errors: [],
  modelRequests: [
    { phase: 'jobs', mode: 'up', request: 'GET /v1/models/claude-haiku-5-5', count: 20 },
    { phase: 'search', mode: 'up', request: 'POST /v1/messages', count: 4 },
  ],
  jobCalls: jobCalls(),
  breakers: [
    ...look('outage', 5, 'jobs', 0, 0),
    ...look('outage', 5, 'search', 0, 0),
    ...look('recovered', 2, 'jobs', 0, 0),
    ...look('recovered', 2, 'search', 0, 0),
  ],
};

const notice = (endpoint: number, word: 'down' | 'up', phase: 'outage' | 'recovered') => ({
  // One notice says that both are down, and one that both are back.
  event: phase === 'outage' ? 1 : 3,
  endpoint,
  word,
  phase,
  // The second slot of the outage, and the first after it.
  at: phase === 'outage' ? '2026-12-23T15:00:21.000Z' : '2026-12-23T16:45:21.000Z',
});

/** The four arms of the gate, each as `refused` left its records. */
export const outageArms = (): ArmRecord[] =>
  (['refused', 'refused_after_searches', 'hang', 'error_503'] as const).map((arm) => ({
    ...refused,
    plan: { ...PLANS.refused, arm },
  }));

export const refused: ArmRecord = {
  ...control,
  plan: PLANS.refused,
  searches: [
    lostSearch('before slot 5, no. 1'),
    lostSearch('before slot 5, no. 2'),
    judgedSearch('after the last slot', 'recovered'),
  ],
  notices: [
    notice(2, 'down', 'outage'),
    notice(1, 'down', 'outage'),
    notice(2, 'up', 'recovered'),
    notice(1, 'up', 'recovered'),
  ],
  deliveries: [delivery('system'), delivery('price_drop'), delivery('system')],
  // One probe for each endpoint, at the first slot after the outage.
  modelRequests: [{ phase: 'jobs', mode: 'up', request: 'POST /v1/messages', count: 2 }],
  jobCalls: jobCalls({
    phase: 'recovered',
    slot: 1,
    heard: [PROBE, PROBE],
    probed: [1, 2],
    open: [],
    failed: [],
    opened: [],
  }),
  // Two searches whose calls failed, and the probe that worked.
  breakers: [
    ...[1, 2, 3, 4, 5].flatMap((slot) => look('outage', slot, 'jobs', 0, 0)),
    ...look('outage', 5, 'search', 0, 1),
    ...look('outage', 5, 'search', 1, 2),
    ...[5, 6, 7, 8].flatMap((slot) => look('outage', slot, 'jobs', 2, 2)),
    ...look('recovered', 1, 'jobs', 2, 0),
    ...look('recovered', 2, 'jobs', 0, 0),
    ...look('recovered', 2, 'search', 0, 0),
  ],
};
