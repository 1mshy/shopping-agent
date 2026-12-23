// One invocation of a run: its manifest, its ledger, the lab, the batches. Everything that spends is
// written down before it starts and again when it ends, so that what leaves no record (a probe that
// fails, a batch that throws, a killed process) is booked at its worst case by the next invocation.
import { PROBE_RESERVE_NANOS } from '../../search/lib/live.ts';
import { mayAskAgain, standing } from './attempts.ts';
import { appendLine, checkEndpoint, checkManifest, type Manifest, readRecords } from './files.ts';
import { bookedBefore, type RunEnd, runBatches } from './loop.ts';
import type { Batch } from './plan.ts';
import type { Lab } from './step.ts';

export { PROBE_RESERVE_NANOS };

export async function runSession(options: {
  readonly dir: string;
  readonly manifest: Omit<Manifest, 'endpoint'>;
  readonly planned: readonly Batch[];
  readonly limit: number;
  readonly key: string | null;
  readonly openLab: () => Promise<Lab>;
  readonly say: (line: string) => void;
}): Promise<RunEnd> {
  const { dir, planned, limit, key, say } = options;
  const { capNanos } = options.manifest;
  checkManifest(dir, options.manifest, key);
  const { records, probes, open, probesStarted } = readRecords(dir);
  const last = standing(records);
  const again = new Set(last.filter(mayAskAgain).map((r) => r.key));
  const done = new Set(last.map((r) => r.key));
  // First the ones that got no reply, once more; then what was never recorded, in the plan's order.
  const todo = [
    ...planned.filter((p) => again.has(p.key)),
    ...planned.filter((p) => !done.has(p.key)),
  ];
  say(
    `${planned.length} batches, ${done.size} recorded, ${again.size} of them to be asked once more`,
  );
  const spent = {
    before: records,
    openBatches: open.batches,
    probes: [...probes.map((p) => p.costNanos), ...Array.from({ length: open.probes }, () => null)],
    probeReserveNanos: PROBE_RESERVE_NANOS,
  };
  const guard = bookedBefore({ ...spent, capNanos });
  const end = (stopped: RunEnd['stopped']) => ({
    ...{ stopped, spentNanos: guard.spentNanos, started: 0 },
  });
  if (todo.length === 0) return end('done');
  if (!guard.fits(PROBE_RESERVE_NANOS)) return end('cap');
  const probeKey = `probe#${probesStarted + 1}`;
  appendLine(dir, { kind: 'started', key: probeKey }, key);
  const lab = await options.openLab();
  try {
    appendLine(dir, { kind: 'probe', key: probeKey, costNanos: lab.probeNanos }, key);
    checkEndpoint(dir, lab.endpoint, key);
    return await runBatches({
      ...{ todo, ...spent, capNanos, limit },
      probes: [...spent.probes, lab.probeNanos],
      judge: async (batch) => ({
        ...(await lab.judge(batch)),
        attempt: again.has(batch.key) ? 2 : 1,
      }),
      start: (batch) => appendLine(dir, { kind: 'started', key: batch.key }, key),
      write: (record) => {
        appendLine(dir, record, key);
        const cost =
          record.costNanos === null ? 'cost unknown' : `USD ${(record.costNanos / 1e9).toFixed(6)}`;
        say(`${record.key}: ${record.status}, ${record.rows.length} rows, ${cost}`);
      },
    });
  } finally {
    lab.close();
  }
}
