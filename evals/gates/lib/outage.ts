// Gate 2, the model outage drill: one arm is one install (world.ts) taken through the same instants
// of its clock: two listings are watched and read six times, the model's server goes down as one
// watched price drops, the health job's slots pass with searches between them, and the server comes
// back. The control arm lives the same hours with the model up, and the watches of an arm are
// compared with the control's. This file runs an arm and records it; outage-checks.ts judges it.
import { createClock } from './clock.ts';
import {
  ASKED,
  MODEL,
  type ModelServer,
  SCRIPTED_KEY,
  type ServerMode,
  startModelServer,
} from './model-server.ts';
import { createShops, type Product, startEngine } from './shops.ts';
import { type BreakerShot, type JobRunShot, openWorld, type SearchShot } from './world.ts';

const MINUTE = 60_000;
const QUARTER = 15 * MINUTE;
export const HEALTH_JOB = 'llm-health';

export const ARM_NAMES = [
  'control',
  'refused',
  'refused_after_searches',
  'hang',
  'error_503',
] as const;
export type ArmName = (typeof ARM_NAMES)[number];

export interface ArmPlan {
  readonly arm: ArmName;
  /** What the server does during the outage; `up` is the control. */
  readonly down: ServerMode;
  readonly slots: number;
  readonly recoverySlots: number;
  /** Searches in the minutes before an outage slot (1 is the first after the server went down). */
  readonly searches: readonly { readonly beforeSlot: number; readonly count: number }[];
  /**
   * The first slot at which the health job can call the endpoints down: 1 when searches have opened
   * their breakers before it, else 2, since one run that cannot reach them is not evidence yet
   * (llm/health.ts). Null where nothing goes down.
   */
  readonly noticeAtSlot: number | null;
}

/** The gate's plan. Four searches: the third failed call opens a breaker, the fourth meets it. */
export const PLANS: Readonly<Record<ArmName, ArmPlan>> = {
  control: {
    arm: 'control',
    down: 'up',
    slots: 8,
    recoverySlots: 2,
    searches: [{ beforeSlot: 5, count: 1 }],
    noticeAtSlot: null,
  },
  /** The health job finds the outage by itself, twice unreachable, before anyone searches. */
  refused: {
    arm: 'refused',
    down: 'closed',
    slots: 8,
    recoverySlots: 2,
    searches: [{ beforeSlot: 5, count: 4 }],
    noticeAtSlot: 2,
  },
  /** The searches open the breakers first, and the health job hears it from them. */
  refused_after_searches: {
    arm: 'refused_after_searches',
    down: 'closed',
    slots: 8,
    recoverySlots: 2,
    searches: [{ beforeSlot: 1, count: 4 }],
    noticeAtSlot: 1,
  },
  hang: {
    arm: 'hang',
    down: 'hang',
    slots: 8,
    recoverySlots: 2,
    searches: [{ beforeSlot: 5, count: 2 }],
    noticeAtSlot: 2,
  },
  /**
   * A server that answers its model record as ever, and every model call 503: only a call that works
   * can tell its recovery from its outage. The second searches open the breakers again before slot 5.
   */
  error_503: {
    arm: 'error_503',
    down: 'error_503',
    slots: 8,
    recoverySlots: 2,
    searches: [
      { beforeSlot: 1, count: 4 },
      { beforeSlot: 5, count: 4 },
    ],
    noticeAtSlot: 1,
  },
};

export type Phase = 'before' | 'outage' | 'recovered';

export interface ArmRecord {
  readonly plan: ArmPlan;
  readonly clock: {
    /** How the outage's instants were reached; the hours before it are always jumped. */
    readonly mode: 'offset' | 'real';
    readonly offsetMsAtDown: number;
    readonly offsetMsAtEnd: number;
    readonly machineStartedAt: string;
    readonly machineEndedAt: string;
    /** On the drill's clock. */
    readonly startedAt: string;
    readonly downAt: string;
    readonly upAt: string;
  };
  readonly endpoints: readonly number[];
  readonly searches: readonly (SearchShot & { readonly phase: Phase })[];
  readonly health: readonly (JobRunShot & { readonly phase: Phase })[];
  /** One entry for each endpoint a health notice names as down or back; `event` is the notice. */
  readonly notices: readonly {
    readonly event: number;
    readonly endpoint: number;
    readonly word: 'down' | 'up';
    readonly at: string;
    readonly phase: Phase;
  }[];
  readonly reads: readonly {
    readonly url: string;
    readonly at: string;
    readonly sticker: number | null;
    readonly currency: string;
    readonly availability: string;
    readonly phase: Phase;
  }[];
  readonly alerts: readonly {
    readonly kind: string;
    readonly url: string;
    readonly at: string;
    readonly phase: Phase;
  }[];
  readonly deliveries: readonly {
    readonly of: string;
    readonly channel: string;
    readonly state: string;
    readonly attempts: number;
    /** When the channel took it; null while it has not. */
    readonly acceptedAt: string | null;
  }[];
  readonly channels: readonly string[];
  readonly jobRuns: number;
  readonly failedJobRuns: readonly JobRunShot[];
  readonly errors: readonly string[];
  /** What reached the scripted server. A closed port sees nothing. */
  readonly modelRequests: readonly {
    readonly phase: string;
    readonly mode: ServerMode;
    readonly request: string;
    readonly count: number;
  }[];
  /** The model calls of the server's jobs, health slot by slot; slot 0 is all the time before. */
  readonly jobCalls: readonly {
    readonly phase: Phase;
    readonly slot: number;
    /** The calls that reached the scripted server: whether with the stored key, and the body. */
    readonly heard: readonly { readonly keyed: boolean; readonly body: unknown }[];
    /** The endpoints whose probe was recorded, one entry a probe. */
    readonly probed: readonly number[];
    /** The endpoints whose breaker was open as the slot began, read before its health run. */
    readonly open: readonly number[];
    /**
     * The endpoints whose breaker counted a failed call, and those whose open window was set later,
     * since the slot before it and while nobody searched.
     */
    readonly failed: readonly number[];
    readonly opened: readonly number[];
  }[];
  /**
   * Every look at an endpoint's breaker beside the look before it, in order: as a slot's searches
   * begin, after each of them, and two minutes after the slot. `over` is what went on between the
   * two: a search, or only the server's jobs.
   */
  readonly breakers: readonly {
    readonly phase: Phase;
    readonly slot: number;
    readonly over: 'jobs' | 'search';
    /** The model calls that the search made to this endpoint; 0 over the jobs. */
    readonly calls: number;
    readonly endpoint: number;
    readonly before: BreakerShot;
    readonly after: BreakerShot;
  }[];
}

/**
 * How long before a slot, less its `late`, the watched pages are read and the searches begin. They must
 * end before the slot, or its health run falls among them: the two that wait out a silent server take
 * 80 s. A breaker they open stays open for 5 minutes, which is past the slot.
 */
const BEFORE_SLOT_MS = 4 * MINUTE;

/** The two pages a search finds: the product itself, and one the rules leave undecided. */
export const EXACT_URL = 'https://www.north-audio.example/p/zx100';
export const UNDECIDED_URL = 'https://www.case-corner.example/p/zx100-case';
/** The two watched pages; the first drops by 10% as the model goes down. */
export const DROPPING_URL = 'https://www.steady-gear.example/p/lamp-l20';
export const FLAT_URL = 'https://www.plain-goods.example/p/kettle-k30';

const pages = (): Record<string, Product> => ({
  [EXACT_URL]: { title: ASKED, brand: 'Acme', mpn: 'ZX100', price: '250.00' },
  [UNDECIDED_URL]: { title: `Case for ${ASKED}`, brand: 'Acme', mpn: 'ZX100', price: '40.00' },
  [DROPPING_URL]: { title: 'Lumo Lamp L20', brand: 'Lumo', mpn: 'L20', price: '100.00' },
  [FLAT_URL]: { title: 'Boilo Kettle K30', brand: 'Boilo', mpn: 'K30', price: '60.00' },
});

/** The next noon UTC at least an hour ahead: one starting instant for every arm of a run. */
export function drillStart(realNow: number = Date.now()): number {
  const day = 24 * 60 * MINUTE;
  const noon = Math.floor(realNow / day) * day + day / 2;
  return noon - realNow >= 60 * MINUTE ? noon : noon + day;
}

/**
 * The endpoints whose breaker counted a failure, and those whose open window was set later, in any look
 * over the jobs of a slot. A count that was cleared meanwhile still has the time of its last failure.
 */
export function movedUp(looks: ArmRecord['breakers'], phase: Phase, slot: number) {
  const over = looks.filter((b) => b.over === 'jobs' && b.phase === phase && b.slot === slot);
  const up = (...what: (keyof BreakerShot)[]) => [
    ...new Set(
      over.filter((b) => what.some((w) => b.after[w] > b.before[w])).map((b) => b.endpoint),
    ),
  ];
  return { failed: up('failures', 'failedAt'), opened: up('openUntil') };
}

/** Whose model an arm's searches ask, each on an endpoint of its own. */
const ROLES = ['planner', 'judge'] as const;

export interface ArmOptions {
  readonly startAt: number;
  /** Waits the outage out on the machine's clock instead of jumping (`--real-time`). */
  readonly realTime?: boolean;
  readonly log?: (line: string) => void;
}

export async function runArm(plan: ArmPlan, options: ArmOptions): Promise<ArmRecord> {
  const machineStartedAt = new Date().toISOString();
  const log = options.log ?? (() => {});
  const { startAt } = options;
  const clock = createClock(startAt);
  const iso = (at: number) => new Date(at).toISOString();
  const shops = createShops(pages());
  const open: { close(): Promise<void> }[] = [];
  try {
    const model: ModelServer = await startModelServer();
    open.push(model);
    const engine = await startEngine([
      { url: EXACT_URL, title: ASKED },
      { url: UNDECIDED_URL, title: `Case for ${ASKED}` },
    ]);
    open.push(engine);
    const world = await openWorld({
      clock,
      shops,
      searxngUrl: engine.url,
      endpoint: { baseUrl: model.baseUrl, model: MODEL, key: SCRIPTED_KEY },
    });
    open.push(world);

    const endpoints = await world.saveEndpoints(ROLES);
    model.phase = 'jobs';
    const reach = async (at: number) => {
      await clock.reach(at, world.wake);
      await world.quiet();
    };
    const searches: (SearchShot & { phase: Phase })[] = [];
    const search = async (phase: Phase, when: string) => {
      model.phase = 'search';
      const shot = await world.search(ASKED, when);
      model.phase = 'jobs';
      searches.push({ ...shot, phase });
      log(`${plan.arm}: search ${when}: ${shot.status} in ${shot.wallMs} ms`);
    };

    const jobCalls: ArmRecord['jobCalls'][number][] = [];
    let [heard, probed] = [0, 0];
    const breakers: ArmRecord['breakers'][number][] = [];
    let shots = world.breakers();
    const lookAtBreakers = (phase: Phase, slot: number, over: 'jobs' | 'search') => {
      const now = world.breakers();
      const made = over === 'search' ? (searches.at(-1)?.calls ?? []) : [];
      for (const { endpoint, breaker: before } of shots) {
        const after = now.find((s) => s.endpoint === endpoint)?.breaker;
        const role = ROLES[endpoints.indexOf(endpoint)];
        const calls = made.filter((c) => c.role === role && c.attempts > 0).length;
        if (after !== undefined) {
          breakers.push({ phase, slot, over, calls, endpoint, before, after });
        }
      }
      shots = now;
    };
    const noteJobCalls = (phase: Phase, slot: number, startsAt: number) => {
      const calls = model.requests.filter((r) => r.phase === 'jobs' && r.method === 'POST');
      const probes = world.probes();
      const open = shots.filter((s) => s.breaker.openUntil > startsAt).map((s) => s.endpoint);
      lookAtBreakers(phase, slot, 'jobs');
      jobCalls.push({
        phase,
        slot,
        heard: calls.slice(heard).map(({ keyed, body }) => ({ keyed, body })),
        probed: probes.slice(probed),
        open,
        ...movedUp(breakers, phase, slot),
      });
      [heard, probed] = [calls.length, probes.length];
    };

    world.start();
    // The jobs a first start runs end before the clock moves, or a jump would be past their deadlines.
    await world.quiet();
    await reach(startAt + 3 * MINUTE);
    for (const url of [DROPPING_URL, FLAT_URL]) await world.watch(url);
    await world.quiet();
    // Six reads at the usual price: the watch has its baseline before the model goes.
    for (let k = 1; k <= 5; k += 1) await reach(startAt + (3 + 31 * k) * MINUTE);

    /** The first health slot of the outage: 14:45 on the drill's clock. */
    const slot = (k: number) => startAt + 11 * QUARTER + (k - 1) * QUARTER;
    // A little later each time, so that a listing read every 30 minutes is due by the same step.
    const late = (k: number) => k * 10_000;
    await reach(slot(1) - 3 * MINUTE);
    noteJobCalls('before', 0, clock.now());
    await model.set(plan.down);
    const drop = shops.pages.get(DROPPING_URL);
    if (drop !== undefined) drop.price = '90.00';
    const downAt = clock.now();
    const offsetMsAtDown = clock.offsetMs();
    if (options.realTime === true) clock.mode = 'real';
    log(`${plan.arm}: the model's server is ${plan.down} at ${iso(downAt)} (drill clock)`);

    let upAt = Number.POSITIVE_INFINITY;
    for (let k = 1; k <= plan.slots + plan.recoverySlots; k += 1) {
      if (k === plan.slots + 1) {
        await model.set('up');
        upAt = clock.now();
        log(`${plan.arm}: the model's server is up at ${iso(upAt)} (drill clock)`);
      }
      const before = slot(k) - BEFORE_SLOT_MS + late(k);
      await reach(before);
      const due = k > plan.slots ? 0 : (plan.searches.find((s) => s.beforeSlot === k)?.count ?? 0);
      // What a search does to the breakers is its own; all that comes before and after is the jobs'.
      if (due > 0) lookAtBreakers('outage', k, 'jobs');
      for (let i = 1; i <= due; i += 1) {
        await search('outage', `before slot ${k}, no. ${i}`);
        lookAtBreakers('outage', k, 'search');
      }
      if (clock.now() >= slot(k)) {
        throw new Error(
          `${plan.arm}: the searches before slot ${k} ran into it: too slow a machine`,
        );
      }
      // The outbox runs each minute. A search takes the clock through the next one by itself; an arm
      // without a search here must not jump over it, or its alert would be late by the drill's doing.
      await reach((Math.floor(before / MINUTE) + 1) * MINUTE);
      const startsAt = slot(k) + 1_000 + late(k);
      await reach(startsAt);
      await reach(slot(k) + 2 * MINUTE + late(k));
      if (k <= plan.slots) noteJobCalls('outage', k, startsAt);
      else noteJobCalls('recovered', k - plan.slots, startsAt);
    }
    await search('recovered', 'after the last slot');
    lookAtBreakers('recovered', plan.recoverySlots, 'search');

    const phaseOf = (at: string): Phase => {
      const t = Date.parse(at);
      return t < downAt ? 'before' : t < upAt ? 'outage' : 'recovered';
    };
    const events = world.events();
    const urls = world.listingUrls();
    const jobRuns = world.jobRuns();
    const seen = new Map<string, ArmRecord['modelRequests'][number]>();
    for (const r of model.requests) {
      const request = `${r.method} ${r.path}`;
      const id = [r.phase, r.mode, request].join(' ');
      const count = (seen.get(id)?.count ?? 0) + 1;
      seen.set(id, { phase: r.phase, mode: r.mode, request, count });
    }
    return {
      plan,
      clock: {
        mode: clock.mode,
        offsetMsAtDown,
        offsetMsAtEnd: clock.offsetMs(),
        machineStartedAt,
        machineEndedAt: new Date().toISOString(),
        startedAt: iso(startAt),
        downAt: iso(downAt),
        upAt: iso(upAt),
      },
      endpoints,
      searches,
      health: jobRuns
        .filter((r) => r.job === HEALTH_JOB)
        .map((r) => ({ ...r, phase: phaseOf(r.startedAt) })),
      notices: events.flatMap((e) => {
        const [, down = '', up = ''] =
          /^llm-outage:.*:down=([\d,]*):up=([\d,]*)$/.exec(e.key) ?? [];
        const named = (ids: string, word: 'down' | 'up') =>
          ids
            .split(',')
            .filter((id) => id !== '')
            .map((id) => ({
              event: e.id,
              endpoint: Number(id),
              word,
              at: e.createdAt,
              phase: phaseOf(e.createdAt),
            }));
        return [...named(down, 'down'), ...named(up, 'up')];
      }),
      reads: world.sweepReads().map((r) => ({ ...r, phase: phaseOf(r.at) })),
      alerts: events
        .filter((e) => e.kind !== 'system')
        .map((e) => ({
          kind: e.kind,
          url: urls.get(e.listingId ?? -1) ?? '?',
          at: e.createdAt,
          phase: phaseOf(e.createdAt),
        })),
      deliveries: world.deliveries().map((d) => ({
        of: events.find((e) => e.id === d.eventId)?.kind ?? '?',
        channel: d.channel,
        state: d.state,
        attempts: d.attempts,
        acceptedAt: d.acceptedAt,
      })),
      channels: world.channels(),
      jobRuns: jobRuns.length,
      failedJobRuns: jobRuns.filter((r) => r.status !== 'completed'),
      errors: world.errors,
      modelRequests: [...seen.values()],
      jobCalls,
      breakers,
    };
  } finally {
    for (const o of open.reverse()) await o.close();
  }
}
