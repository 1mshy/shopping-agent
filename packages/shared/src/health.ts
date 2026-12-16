import { z } from 'zod';
import { Timestamp } from './common.ts';
import { JobRunStatus, LlmEndpointRole, Rung } from './vocab.ts';

/** One scheduled job in health: counts and times only (S§5.8). */
export const HealthJob = z.object({
  name: z.string(),
  running: z.boolean(),
  /** The earliest slot not yet run. */
  nextRunAt: Timestamp.nullable(),
  lastRun: z
    .object({ status: JobRunStatus, startedAt: Timestamp, endedAt: Timestamp.nullable() })
    .nullable(),
  /** Runs skipped because the network was not there (the DNS gate). */
  skippedRuns: z.number().int().nonnegative(),
});
export type HealthJob = z.infer<typeof HealthJob>;

/** Response of `GET /api/health`. Public: the only API route without auth (S§5.13). */
export const HealthResponse = z.object({
  status: z.enum(['ok', 'degraded']),
  version: z.string(),
  uptimeS: z.number().nonnegative(),
  db: z.enum(['ok', 'error']),
  /** The highest applied migration (S§5.14 Upgrades). */
  migrationLevel: z.number().int().nonnegative(),
  rssBytes: z.number().int().nonnegative(),
  /** The fetch rungs this build can use (S§5.8). */
  rungs: z.array(Rung),
  /** Last and next runs and skipped runs per scheduled job; empty until the scheduler runs. */
  jobs: z.array(HealthJob),
  /**
   * Per LLM role (S§5.7): whether an enabled endpoint serves it and whether its breaker is open.
   * States only, no names. Absent when the server has no endpoint service or cannot read it (a
   * broken database: the rest of the answer is then as it always was).
   */
  llm: z
    .record(LlmEndpointRole, z.object({ configured: z.boolean(), breakerOpen: z.boolean() }))
    .optional(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
