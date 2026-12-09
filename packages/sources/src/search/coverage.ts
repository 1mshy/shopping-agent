// An engine of the report as a source of the coverage record (S§2 invariant 8,
// packages/shared coverage.ts): "A web-search source is one engine, so an unresponsive engine shows
// as its own entry". The counts of listings found and verified are the pipeline's, after it reads
// the hits; here they are 0.
import type { CoverageSource } from '@agentic-dasher/shared';
import type { EngineReport } from './types.ts';

/** The coverage id of an engine key: `searxng:brave` is `searxng-brave` (shared vocab SourceId). */
export function coverageEngineId(engine: string): string {
  const id = engine
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 48);
  return id === '' ? 'engine' : id;
}

/**
 * The engine's coverage entry. Answered, empty or cached: completed. Throttled (a refusal, a CAPTCHA,
 * access denied): walled, not completed. Timed out or cancelled: timedOut. Errored: attempted only.
 * Skipped (no token, backing off): enabled and not attempted.
 */
export function engineCoverage(
  report: EngineReport,
): Extract<CoverageSource, { kind: 'web_search' }> {
  const skipped = report.status === 'skipped_no_tokens' || report.status === 'skipped_backoff';
  return {
    kind: 'web_search',
    engine: coverageEngineId(report.engine),
    enabled: true,
    attempted: !skipped,
    completed:
      report.status === 'answered' || report.status === 'empty' || report.status === 'cached',
    walled: report.status === 'throttled',
    timedOut: report.status === 'timed_out',
    foundUnverified: 0,
    verified: 0,
  };
}
