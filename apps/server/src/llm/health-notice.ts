// What the health job tells a person of the model endpoints (S§5.7 "Reliability", P2-H7): one notice
// for an outage, not one for each endpoint. The job stores what it holds each endpoint to be and
// whether that was told (llm_endpoint.health_json); from that alone this says whether a notice is due
// and what it says. At most one a run, for the whole app:
//
// - The first "down" of a server (the base URL's scheme, host and port) is told at once, and so is the
//   end of all that was told down there.
// - Any other difference between what was told and what is so (an endpoint that fails later on the same
//   server, one that is back while another stays down) is told once it has stood for an hour.
// - A notice says what went down, what is back and what is still down. The newest replaces every one
//   before it (notify/record.ts replaceWaitingHealth). So an endpoint told down that a notice leaves
//   out (its "back" is held, or it is switched off) does not count as told down by it: found down after
//   that, it is told again once it has stood for an hour, or sooner with whatever else is told.
// - The n-th "back" within 24 hours waits until it has stood for n-1 hours, and no other notice says it
//   meanwhile: an endpoint that comes and goes all day is not told each time. A "down" never waits for
//   this: an endpoint whose "back" is held is not taken as an outage that is still on.
import { z } from 'zod';

export const DOWN_REASONS = [
  'breaker_open',
  'key_unreadable',
  'unreachable',
  'key_refused',
] as const;
export type DownReason = (typeof DOWN_REASONS)[number];

/**
 * `reason`: the newest found, null while none is known; `told`: the last notice that named it said
 * "down"; `leftOut`: a later notice has not named it.
 */
export const HealthState = z.strictObject({
  down: z.boolean(),
  reason: z.enum(DOWN_REASONS).nullable(),
  since: z.iso.datetime(),
  told: z.boolean(),
  leftOut: z.literal(true).optional(),
});
export type HealthState = z.infer<typeof HealthState>;

/** An endpoint's health_json. */
export const healthOf = (json: unknown): HealthState | null =>
  HealthState.safeParse(json).data ?? null;

/**
 * What an endpoint is held to be as it is switched on: nothing from before shows that it works, neither
 * a call nor a "back" that was not said yet.
 */
export function switchedOn(json: unknown, at: string) {
  const was = healthOf(json);
  return { workedAt: null, health: was === null ? null : { ...was, down: true, since: at } };
}

/** How long a difference stands before it is told, where a notice of its server has been sent. */
export const LATER_CHANGE_MS = 3_600_000;
const HOUR_MS = 3_600_000;
/** Runs come a little early or late: a wait is over at the slot that ends it, not at the one after. */
export const SLACK_MS = 300_000;

/** An endpoint in use, as the job holds it. */
export interface Member {
  readonly id: number;
  readonly server: string;
  readonly role: string;
  readonly name: string;
  /** Null: up, and nothing is owed. */
  readonly state: HealthState | null;
  /** Whether this run has looked at it. If not, nothing new is said of it. */
  readonly seen: boolean;
  /** This run could not reach it, for the first time: no "back" is said of it now. */
  readonly missedOnce: boolean;
}

export interface Notice {
  readonly downs: readonly Member[];
  readonly ups: readonly Member[];
  readonly still: readonly Member[];
  readonly text: string;
}

const WORDS: Record<DownReason, readonly [one: string, many: string]> = {
  breaker_open: ['its last calls failed', 'their last calls failed'],
  key_unreadable: [
    'its stored key cannot be decrypted, so enter it again',
    'their stored keys cannot be decrypted, so enter them again',
  ],
  unreachable: ['it cannot be reached', 'they cannot be reached'],
  key_refused: ['it refused the stored key', 'they refused the stored key'],
};

/** The notice that is due, or null. `backs`: how many notices of the last 24 hours said "back". */
export function noticeDue(all: readonly Member[], backs: number, now: number): Notice | null {
  const stood = ({ state }: Member, ms: number) =>
    state !== null && now - Date.parse(state.since) >= ms - SLACK_MS;
  const isDown = (m: Member) => m.state?.down === true;
  const told = (m: Member) => m.state?.told === true;
  const held = (m: Member) => told(m) && !isDown(m) && (m.missedOnce || !stood(m, backs * HOUR_MS));
  const leftOut = (m: Member) => m.state?.leftOut === true;
  /** The newest notice says that it is down. */
  const named = (m: Member) => told(m) && !leftOut(m);

  const downs = all.filter((m) => m.seen && isDown(m) && !named(m));
  const ups = all.filter((m) => m.seen && !isDown(m) && told(m) && !held(m));
  const due = [...downs, ...ups].some((m) => {
    const beside = all.filter((x) => x.server === m.server);
    const later = beside.some(isDown(m) ? (x) => named(x) && !held(x) : isDown);
    return stood(m, later || (isDown(m) && leftOut(m)) ? LATER_CHANGE_MS : 0);
  });
  if (!due) return null;
  const still = all.filter((m) => isDown(m) && named(m));
  return { downs, ups, still, text: textOf(downs, ups, still) };
}

const list = (parts: readonly string[]) =>
  parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;

/** By its role and name (at most 100 characters of it, on one line), never its URL or its key. */
const nameOf = (m: Member) => {
  const name = [...m.name.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')].slice(0, 100).join('');
  return `the ${m.role} model "${name}"`;
};
const withReason = (m: Member) => {
  const reason = m.state?.reason ?? null;
  return reason === null ? nameOf(m) : `${nameOf(m)} (${WORDS[reason][0]})`;
};

function textOf(
  downs: readonly Member[],
  ups: readonly Member[],
  still: readonly Member[],
): string {
  const parts: string[] = [];
  const say = (s: string) => parts.push(s.charAt(0).toUpperCase() + s.slice(1));
  if (ups.length > 0) say(`${list(ups.map(nameOf))} ${ups.length > 1 ? 'are' : 'is'} back.`);
  if (downs.length > 0) {
    const many = downs.length > 1;
    const down = `${many ? 'are' : 'is'} down${still.length > 0 ? ' too' : ''}`;
    const reasons = new Set(downs.map((m) => m.state?.reason ?? null));
    const [reason = null] = reasons;
    if (reasons.size > 1 || reason === null) say(`${list(downs.map(withReason))} ${down}.`);
    else say(`${list(downs.map(nameOf))} ${down}: ${WORDS[reason][many ? 1 : 0]}.`);
  }
  if (still.length > 0) say(`still down: ${list(still.map(withReason))}.`);
  else if (downs.length > 0) {
    const they = downs.length > 1 ? 'they do' : 'it does';
    say(`model-assisted steps use rules only while ${they} not answer.`);
  }
  return parts.join(' ');
}
