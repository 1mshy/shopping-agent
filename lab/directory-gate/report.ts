// The directory gate's report (docs/plan.md, Phase 1 exit criteria: "verified stores per product
// and identity precision (tiers 1-2 only)"), computed from the records run.ts saved, nothing else.
// Pure functions over the records; the command line only reads files and prints.
//
// Per split (one output directory holds one side):
// - n products (complete ones: every sample store recorded, every taken page recorded);
// - distinct directly verified stores per product: stores with at least one read page whose own
//   verdict is `exact`, as a distribution from 0 to 4, with mean and median, zeros included;
// - stores searched and how their searches went, pages read by outcome kind;
// - exact predictions: read pages judged `exact`;
// - with a labels file: correctly predicted exact identities (pages a labeller marked `correct`)
//   and precision = correct / (correct + wrong), with that n; `cannot_tell` and unlabelled rows
//   are counted apart and left out of the precision.
// It also writes a label sheet: one row per exact prediction with the product's identity and the
// page's stated facts and URL, the verdict column empty. The sheet leaves out the matcher's rule and
// tier and nothing else. A filled sheet is the labels file; `validateLabels` checks it.
//
// Usage: node lab/directory-gate/report.ts --out lab/out/<dir> [--labels <file>] [--sheet <file>]
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PageRecord, ProductRecord, StoreRecord } from './run.ts';
import type { GoldIdentity, Side } from './sample.ts';

export interface Records {
  readonly products: readonly ProductRecord[];
  readonly stores: readonly StoreRecord[];
  readonly pages: readonly PageRecord[];
}

export interface WireMeta {
  readonly site: string;
  readonly status?: number;
  readonly error?: string;
}

export const VERDICTS = ['correct', 'wrong', 'cannot_tell'] as const;
export type LabelVerdict = (typeof VERDICTS)[number];

export interface LabelRow {
  readonly key: string;
  readonly productId: string;
  readonly identity: GoldIdentity;
  readonly store: string;
  readonly url: string;
  readonly page: {
    readonly title: string | null;
    readonly brand: string | null;
    readonly mpn: string | null;
    readonly gtin: string | null;
    readonly sku: string | null;
    readonly options: Readonly<Record<string, string>>;
  };
  readonly verdict: LabelVerdict | null;
  readonly note: string;
}

export interface LabelSheet {
  readonly formatVersion: 1;
  readonly side: Side;
  readonly instructions: string;
  readonly rows: readonly LabelRow[];
}

export const LABEL_INSTRUCTIONS =
  'For each row: does the page (its title, brand, MPN, GTIN and options as stated, and its URL) offer exactly the product of the identity, including every must-have attribute and the pack quantity? verdict: "correct" (it is that product), "wrong" (another product, variant, bundle, part or pack), or "cannot_tell" (the page does not state enough). Put the reason in note.';

export const pageKey = (p: Pick<PageRecord, 'productId' | 'host' | 'storePosition' | 'position'>) =>
  `${p.productId}|${p.host}|${p.storePosition}-${p.position}`;

export interface Distribution {
  readonly n: number;
  /** counts[k]: products with exactly k directly verified stores. */
  readonly counts: readonly number[];
  readonly mean: number | null;
  readonly median: number | null;
}

export function distribution(values: readonly number[], max = 4): Distribution {
  const counts = Array.from({ length: max + 1 }, () => 0);
  for (const v of values) counts[Math.min(v, max)] = (counts[Math.min(v, max)] ?? 0) + 1;
  if (values.length === 0) return { n: 0, counts, mean: null, median: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  return {
    n: values.length,
    counts,
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    median,
  };
}

const tally = (keys: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const k of keys) out[k] = (out[k] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
};

export interface ProductLine {
  readonly productId: string;
  readonly complete: boolean;
  readonly storesRecorded: number;
  readonly storesPlanned: number;
  readonly verifiedStores: readonly string[];
}

export interface SplitReport {
  readonly side: Side | null;
  readonly products: readonly ProductLine[];
  readonly verified: Distribution;
  readonly stores: {
    readonly recorded: number;
    readonly byGate: Record<string, number>;
    readonly bySearch: Record<string, number>;
    readonly byRoute: Record<string, number>;
    /**
     * For each store not searched or whose search failed: the last fetcher answer of its step
     * that was not `ok` or `not_found` (kind and reason), or `none` when there was none.
     */
    readonly stoppedBy: Record<string, number>;
    readonly answered: number;
  };
  readonly pages: {
    readonly taken: number;
    readonly byOutcome: Record<string, number>;
    readonly byFailure: Record<string, number>;
    readonly judged: Record<string, number>;
    readonly roleAtLookup: Record<string, number>;
  };
  readonly exactPredictions: number;
  readonly exactList: readonly {
    readonly key: string;
    readonly url: string;
    readonly title: string | null;
  }[];
  /** Exact predictions on pages the lookup itself had linked as tracked (read by the server too). */
  readonly exactOnTracked: number;
  readonly labels: {
    readonly correct: number;
    readonly wrong: number;
    readonly cannotTell: number;
    readonly unlabelled: number;
    readonly precision: number | null;
    readonly n: number;
    readonly storesConfirmed: number;
  } | null;
}

/**
 * A store's stop: `<gate>: <kind>[ <reason or code>]` of its last answer not ok or not_found; for
 * a search that failed with no such answer (the store answered something the route cannot use),
 * `<gate>: <route> <result>`; else `<gate>: none`.
 */
export function stopOf(s: StoreRecord): string {
  const bad = (s.fetches ?? []).filter(
    (f) => f.outcome.kind !== 'ok' && f.outcome.kind !== 'not_found',
  );
  const last = bad.at(-1)?.outcome as { kind: string; reason?: string; code?: string } | undefined;
  if (last === undefined && s.search.state === 'failed' && s.search.result !== null)
    return `${s.gate}: ${s.search.route ?? 'no route'} ${s.search.result}`;
  if (last === undefined && s.gate === 'fingerprint_incomplete') {
    // The step reused a fingerprint cached by an earlier product's step: its probes say why.
    const probe = s.fingerprint.probes
      .filter((p) => p.outcome !== 'ok' && p.outcome !== 'not_found')
      .at(-1) as { outcome: string; reason?: string } | undefined;
    if (probe !== undefined)
      return `${s.gate}: ${[probe.outcome, probe.reason].filter(Boolean).join(' ')} (cached fingerprint)`;
  }
  const what =
    last === undefined ? 'none' : [last.kind, last.reason ?? last.code].filter(Boolean).join(' ');
  return `${s.gate}: ${what}`;
}

export function exactPages(records: Records): PageRecord[] {
  return records.pages.filter((p) => p.exact);
}

/** The report of one side. `labels`: a validated labels file, or null. */
export function summarise(records: Records, labels: LabelSheet | null): SplitReport {
  const sides = new Set(records.products.map((p) => p.side));
  if (sides.size > 1) throw new Error('the records hold both sides; report one side at a time');
  const products: ProductLine[] = [];
  const verifiedCounts: number[] = [];
  for (const product of [...records.products].sort((a, b) =>
    a.productId.localeCompare(b.productId),
  )) {
    const stores = records.stores.filter((s) => s.productId === product.productId);
    const pages = records.pages.filter((p) => p.productId === product.productId);
    const taken = stores.reduce((n, s) => n + s.search.taken.length, 0);
    const complete =
      product.stores.every((host, i) => stores.some((s) => s.host === host && s.position === i)) &&
      pages.length === taken;
    const verifiedStores = [...new Set(pages.filter((p) => p.exact).map((p) => p.host))].sort();
    products.push({
      productId: product.productId,
      complete,
      storesRecorded: stores.length,
      storesPlanned: product.stores.length,
      verifiedStores,
    });
    if (complete) verifiedCounts.push(verifiedStores.length);
  }
  const done = new Set(products.filter((p) => p.complete).map((p) => p.productId));
  const stores = records.stores.filter((s) => done.has(s.productId));
  const pages = records.pages.filter((p) => done.has(p.productId));
  const exact = pages.filter((p) => p.exact);
  let labelSummary: SplitReport['labels'] = null;
  if (labels !== null) {
    const byKey = new Map(labels.rows.map((r) => [r.key, r.verdict]));
    let correct = 0;
    let wrong = 0;
    let cannotTell = 0;
    let unlabelled = 0;
    const confirmed = new Set<string>();
    for (const p of exact) {
      const v = byKey.get(pageKey(p)) ?? null;
      if (v === 'correct') {
        correct++;
        confirmed.add(`${p.productId}|${p.host}`);
      } else if (v === 'wrong') wrong++;
      else if (v === 'cannot_tell') cannotTell++;
      else unlabelled++;
    }
    labelSummary = {
      correct,
      wrong,
      cannotTell,
      unlabelled,
      n: correct + wrong,
      precision: correct + wrong === 0 ? null : correct / (correct + wrong),
      storesConfirmed: confirmed.size,
    };
  }
  return {
    side: records.products[0]?.side ?? null,
    products,
    verified: distribution(verifiedCounts),
    stores: {
      recorded: stores.length,
      byGate: tally(stores.map((s) => s.gate)),
      bySearch: tally(stores.map((s) => s.search.state)),
      byRoute: tally(stores.map((s) => `${s.search.route ?? 'none'}: ${s.search.state}`)),
      stoppedBy: tally(stores.filter((s) => s.search.state !== 'answered').map(stopOf)),
      answered: stores.filter((s) => s.search.state === 'answered').length,
    },
    pages: {
      taken: stores.reduce((n, s) => n + s.search.taken.length, 0),
      byOutcome: tally(pages.map((p) => p.check?.kind ?? 'not_linked')),
      byFailure: tally(
        pages
          .filter((p) => p.check !== null && p.check.kind !== 'read')
          .map((p) => `${p.check?.kind}: ${p.check?.reason ?? p.check?.why ?? '-'}`),
      ),
      judged: tally(
        pages
          .filter((p) => p.check?.kind === 'read')
          .map((p) => p.verdict?.relation ?? 'no decision'),
      ),
      roleAtLookup: tally(pages.map((p) => p.roleAtLookup ?? 'not_linked')),
    },
    exactPredictions: exact.length,
    exactList: exact
      .map((p) => ({ key: pageKey(p), url: p.link ?? p.url, title: p.facts?.title ?? null }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    exactOnTracked: exact.filter((p) => p.roleAtLookup === 'tracked').length,
    labels: labelSummary,
  };
}

/** Requests by site and outcome, from the saved exchange metadata. */
export function requestsBySite(metas: readonly WireMeta[]): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const m of [...metas].sort((a, b) => a.site.localeCompare(b.site))) {
    const outcome =
      m.status !== undefined ? `HTTP ${m.status}` : m.error !== undefined ? m.error : 'no answer';
    const site = out[m.site] ?? {};
    site[outcome] = (site[outcome] ?? 0) + 1;
    out[m.site] = site;
  }
  return out;
}

export function labelSheet(records: Records, side: Side): LabelSheet {
  const identities = new Map(records.products.map((p) => [p.productId, p.identity]));
  const rows: LabelRow[] = [];
  for (const p of exactPages(records).sort((a, b) => pageKey(a).localeCompare(pageKey(b)))) {
    const identity = identities.get(p.productId);
    if (identity === undefined) throw new Error(`no product record for ${p.productId}`);
    rows.push({
      key: pageKey(p),
      productId: p.productId,
      identity,
      store: p.host,
      url: p.link ?? p.url,
      page: {
        title: p.facts?.title ?? null,
        brand: p.facts?.brand ?? null,
        mpn: p.facts?.mpn ?? null,
        gtin: p.facts?.gtin ?? null,
        sku: p.facts?.sku ?? null,
        options: p.facts?.options ?? {},
      },
      verdict: null,
      note: '',
    });
  }
  return { formatVersion: 1, side, instructions: LABEL_INSTRUCTIONS, rows };
}

/**
 * Checks a filled sheet against the predictions it labels: same side, known keys only, each key
 * once, a verdict of `correct`, `wrong` or `cannot_tell` (or null: not labelled yet), a note
 * string. Errors are listed, never repaired.
 */
export function validateLabels(
  value: unknown,
  sheet: LabelSheet,
): { ok: true; labels: LabelSheet } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObject(value)) return { ok: false, errors: ['the labels file is not a JSON object'] };
  if (value.formatVersion !== 1) errors.push('formatVersion must be 1');
  if (value.side !== sheet.side) errors.push(`side must be ${sheet.side}`);
  if (!Array.isArray(value.rows)) return { ok: false, errors: [...errors, 'rows must be a list'] };
  const known = new Set(sheet.rows.map((r) => r.key));
  const seen = new Set<string>();
  const rows: LabelRow[] = [];
  for (const [i, row] of value.rows.entries()) {
    if (!isObject(row)) {
      errors.push(`row ${i}: not an object`);
      continue;
    }
    const key = row.key;
    if (typeof key !== 'string' || !known.has(key)) {
      errors.push(`row ${i}: unknown key ${String(key)}`);
      continue;
    }
    if (seen.has(key)) errors.push(`row ${i}: ${key} labelled twice`);
    seen.add(key);
    const verdict = row.verdict;
    if (verdict !== null && !VERDICTS.includes(verdict as LabelVerdict)) {
      errors.push(`row ${i}: verdict must be correct, wrong, cannot_tell or null`);
    }
    if (typeof row.note !== 'string') errors.push(`row ${i}: note must be a string`);
    const base = sheet.rows.find((r) => r.key === key) as LabelRow;
    rows.push({
      ...base,
      verdict: (verdict ?? null) as LabelVerdict | null,
      note: String(row.note ?? ''),
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, labels: { ...sheet, rows } };
}

const fmt = (x: number | null, digits = 2) => (x === null ? 'n/a' : x.toFixed(digits));
const lines = (record: Record<string, number>) =>
  Object.entries(record).map(([k, v]) => `    ${k}: ${v}`);

export function formatReport(
  report: SplitReport,
  requests: Record<string, Record<string, number>> | null,
): string {
  const out: string[] = [];
  const complete = report.products.filter((p) => p.complete);
  out.push(`Directory gate, side ${report.side ?? '(no records)'}`);
  out.push(
    `  products: ${complete.length} complete of ${report.products.length} with records (n = ${report.verified.n})`,
  );
  for (const p of report.products.filter((x) => !x.complete)) {
    out.push(
      `    incomplete: ${p.productId} (${p.storesRecorded} of ${p.storesPlanned} stores recorded), left out below`,
    );
  }
  out.push('  directly verified stores per product (complete products, zeros included):');
  for (const [k, n] of report.verified.counts.entries()) out.push(`    ${k}: ${n}`);
  out.push(`    mean ${fmt(report.verified.mean)}, median ${fmt(report.verified.median, 1)}`);
  for (const p of complete) {
    out.push(
      `    ${p.productId}: ${p.verifiedStores.length}${p.verifiedStores.length ? ` (${p.verifiedStores.join(', ')})` : ''}`,
    );
  }
  out.push(
    `  stores: ${report.stores.recorded} recorded, ${report.stores.answered} searches answered`,
  );
  out.push('    by gate:', ...lines(report.stores.byGate).map((l) => `  ${l}`));
  if (Object.keys(report.stores.stoppedBy).length > 0)
    out.push(
      '    not answered, last refusal or failure:',
      ...lines(report.stores.stoppedBy).map((l) => `  ${l}`),
    );
  out.push('    by route and search state:', ...lines(report.stores.byRoute).map((l) => `  ${l}`));
  out.push(`  pages: ${report.pages.taken} taken (first two per store)`);
  out.push('    by outcome:', ...lines(report.pages.byOutcome).map((l) => `  ${l}`));
  if (Object.keys(report.pages.byFailure).length > 0)
    out.push('    not read, by reason:', ...lines(report.pages.byFailure).map((l) => `  ${l}`));
  out.push('    read pages by verdict:', ...lines(report.pages.judged).map((l) => `  ${l}`));
  out.push('    role the lookup gave:', ...lines(report.pages.roleAtLookup).map((l) => `  ${l}`));
  out.push(`  exact predictions: ${report.exactPredictions}`);
  for (const e of report.exactList) out.push(`    ${e.key}: ${e.title ?? '(no title)'} <${e.url}>`);
  out.push(`    of them on pages the lookup linked as tracked: ${report.exactOnTracked}`);
  if (report.labels === null) {
    out.push(
      '  correctly predicted exact identities: not filled (no labels file); precision not computed',
    );
  } else {
    const l = report.labels;
    out.push(
      `  correctly predicted exact identities: ${l.correct} (wrong ${l.wrong}, cannot tell ${l.cannotTell}, unlabelled ${l.unlabelled})`,
    );
    out.push(
      `  identity precision (tiers 1-2): ${fmt(l.precision, 3)} (n = ${l.n}: correct + wrong)`,
    );
    out.push(`  stores with a confirmed exact page: ${l.storesConfirmed}`);
  }
  if (requests !== null) {
    out.push('  requests by site and outcome (every exchange in this directory):');
    for (const [site, outcomes] of Object.entries(requests)) {
      const total = Object.values(outcomes).reduce((a, b) => a + b, 0);
      out.push(
        `    ${site}: ${total} (${Object.entries(outcomes)
          .map(([k, v]) => `${k} ${v}`)
          .join(', ')})`,
      );
    }
  }
  return `${out.join('\n')}\n`;
}

/** Reads every record under `<out>/records`. */
export function loadRecords(out: string): Records {
  const products: ProductRecord[] = [];
  const stores: StoreRecord[] = [];
  const pages: PageRecord[] = [];
  const root = join(out, 'records');
  if (!existsSync(root)) return { products, stores, pages };
  for (const dir of readdirSync(root).sort()) {
    for (const file of readdirSync(join(root, dir)).sort()) {
      if (!file.endsWith('.json')) continue;
      const record = JSON.parse(readFileSync(join(root, dir, file), 'utf8')) as
        | ProductRecord
        | StoreRecord
        | PageRecord;
      if (record.kind === 'product') products.push(record);
      else if (record.kind === 'store') stores.push(record);
      else if (record.kind === 'page') pages.push(record);
    }
  }
  return { products, stores, pages };
}

export function loadWire(out: string): WireMeta[] {
  const dir = join(out, 'wire');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as WireMeta);
}

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const out = argValue(args, '--out');
  if (out === undefined) {
    console.error(
      'usage: node lab/directory-gate/report.ts --out lab/out/<dir> [--labels file] [--sheet file]',
    );
    process.exit(2);
  }
  const records = loadRecords(out);
  const side = records.products[0]?.side ?? 'dev';
  const sheet = labelSheet(records, side);
  const sheetFile = argValue(args, '--sheet');
  if (sheetFile !== undefined) {
    writeFileSync(sheetFile, `${JSON.stringify(sheet, null, 2)}\n`);
    console.info(`label sheet: ${sheet.rows.length} rows written to ${sheetFile}`);
  }
  let labels: LabelSheet | null = null;
  const labelsFile = argValue(args, '--labels');
  if (labelsFile !== undefined) {
    const checked = validateLabels(JSON.parse(readFileSync(labelsFile, 'utf8')), sheet);
    if (!checked.ok) {
      console.error(`the labels file is not valid:\n  ${checked.errors.join('\n  ')}`);
      process.exit(1);
    }
    labels = checked.labels;
  }
  process.stdout.write(formatReport(summarise(records, labels), requestsBySite(loadWire(out))));
}
