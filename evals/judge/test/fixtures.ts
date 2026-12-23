// Shared by the tests: the candidates as they are built today, labellers that answer by rule, and
// records written by hand. No network, no recorded run and no held-out row.
import { buildB, buildCandidates } from '../lib/candidates.ts';
import { loadDev } from '../lib/files.ts';
import type { Candidates, LabelFile, Row } from '../lib/rows.ts';
import type { BatchRecord } from '../lib/step.ts';

export const DEV = loadDev();
const listing = (url: string, title: string) => ({ url, title });
/** Two recorded searches in the runner's form, with the titles PR 97's corpus cases quote. */
export const LIVE = [
  {
    runId: 'live-x',
    key: 'sn850x-2tb.us#1',
    productId: 'sn850x-2tb',
    split: 'dev',
    intent: {
      name: 'WD_BLACK SN850X 2 TB NVMe SSD',
      brand: 'Western Digital',
      model: 'WD_BLACK SN850X',
      mustHave: [{ attribute: 'capacity', value: '2 TB' }],
    },
    listings: [
      listing('https://a.example/p/1?variant=2', 'WD_BLACK SN850X 2 TB'),
      listing(
        'https://b.example/p/1?variant=2',
        'Western Digital WDS200T2X0E 2TB WD Black SN850X M.2 2280 PCIe NVMe 4.0 Solid State Drive',
      ),
      listing(
        'https://c.example/p/1',
        'WD_BLACK SN850X WDS200T2X0E - SSD - encrypted - 2 TB - internal - M.2 2280',
      ),
    ],
  },
];
LIVE.push({
  ...(LIVE[0] as (typeof LIVE)[number]),
  key: 'sn850x-2tb.us#2',
  listings: LIVE[0]?.listings.slice(0, 2) ?? [],
});

export const BUILT = buildCandidates(DEV, LIVE);
export const CANDIDATES: Candidates = BUILT.candidates;
export const B = buildB(DEV);

/** A labeller who agrees with how every row was made, but for what `differs` says of it. */
export function labeller(
  labellerId: string,
  differs: (row: Row) => Partial<LabelFile['labels'][number]> | undefined = () => undefined,
  candidates = CANDIDATES,
): LabelFile {
  return {
    labellerId,
    model: 'test-model',
    labels: candidates.rows.map((r) => ({
      sheetId: r.sheetId,
      relation: r.truth === 'wrong' ? 'other_model' : 'exact',
      decidable: 'yes',
      ...differs(r),
    })),
  };
}

/** The three label files of a freeze; `differs` is what labeller number `nth` says otherwise. */
export const three = (
  differs?: Parameters<typeof labeller>[1],
  nth = 1,
  candidates = CANDIDATES,
): LabelFile[] =>
  ['l1', 'l2', 'l3'].map((id, i) => labeller(id, i + 1 === nth ? differs : undefined, candidates));

export const record = (
  patch: Partial<BatchRecord> & Pick<BatchRecord, 'key' | 'rows'>,
): BatchRecord => ({
  formatVersion: 1,
  kind: 'batch',
  part: 'A',
  trial: 1,
  attempt: 1,
  status: 'answered',
  verdicts: Object.fromEntries(patch.rows.map((id) => [id, 'exact' as const])),
  differingAttrs: {},
  costNanos: 400_000,
  startedAt: '2026-12-22T00:00:00.000Z',
  wallMs: 1,
  model: 'test-model',
  promptVersions: ['search-judge-1'],
  matcherVersion: 'test',
  calls: [],
  log: [],
  ...patch,
});
