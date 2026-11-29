// One re-read of the listings the 48-hour live check never priced (docs/progress.md, 2026-11-29),
// through the same fetcher and reader ladder the server's sweep builds (apps/server/src/runtime.ts,
// apps/server/src/sweep/check.ts): `createFetcher` on the real network with the wall classifier,
// the session drop on a wall, robots `respect`, a request budget of 8 per read, the platform
// readers and `readListing`. Not part of the test suite; a person runs it.
//
// Differences from the sweep, all on the side of fewer or slower requests: pacing and the playbook
// live in memory (a fresh install's state), every exchange to a host waits until 10 s after the
// previous one to that host, and the read's deadline is 150 s instead of 45 s so that wait does not
// turn into timeouts. Each listing is read exactly once; nothing is retried. Only the 20 approved
// hosts can be reached (a redirect elsewhere fails before it is sent), and at most 60 exchanges in
// all.
//
// The store hints are those a URL watch gives a new store (apps/server/src/watches/service.ts):
// platform unknown, the URL's market prefix, and the URL's query parameters as variant options.
//
// Usage: node lab/reread/run.ts <out-dir> <listing number>...
// Writes every response (headers and body) and one outcome record per listing to out-dir, which
// must be git-ignored (lab/out/).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  bindReaderGet,
  CookieJars,
  classifyResponse,
  createFetcher,
  createHttpNetwork,
  createRequestBudget,
  createRobotsCache,
  dropsSession,
  type FetcherResult,
  type HttpNetwork,
  memoryPacingStore,
  memoryPlaybookStore,
  type RobotsCache,
  sessionSite,
} from '../../packages/fetch/src/index.ts';
import {
  type ListingReadResult,
  PLATFORM_READERS,
  type ReaderContext,
  type ReadRequest,
  readListing,
} from '../../packages/sources/src/index.ts';

const LISTINGS: Readonly<Record<number, string>> = {
  1: 'https://www.bestbuy.ca/en-ca/product/logitech-mx-master-3s-bluetooth-darkfield-high-precision-sensor-mouse-black/19467786',
  2: 'https://www.homedepot.ca/product/dewalt-20v-max-atomic-lithium-ion-compact-1-2-inch-hammer-drill-kit-with-1-2-0ah-battery-charger-and-bag/1001770010',
  3: 'https://www.staples.ca/products/3135031-en-logitech-mx-master-3s-bluetooth-edition-performance-wireless-mouse-black',
  4: 'https://www.rona.ca/en/product/dewalt-20-v-max-brushless-compact-drill-driver-kit-with-battery-charger-dcd793d1-00277649',
  5: 'https://www.homehardware.ca/en/20v-max-12-cordless-hammer-drill-kit-with-battery-charger/p/1239025',
  6: 'https://www.londondrugs.com/products/logitech-mk540-advanced-wireless-keyboard-and-mouse-set-carbon-920-008671/p/L0015914',
  7: 'https://www.visions.ca/sony-top-end-headphones-in-black-openbox',
  8: 'https://www.canadiantire.ca/en/pdp/dewalt-dcd793d1-20v-max-compact-brushless-cordless-1-2-in-drill-driver-0548723p.html',
  9: 'https://www.cdw.ca/product/wd-black-sn770m-wdbdnh0020bbk-wrsn-ssd-2-tb-pcie-4.0-x4-nvme/8475121',
  10: 'https://www.anker.com/ca/products/a1695-anker-power-bank-25000mah-165w?variant=8323451584662',
  11: 'https://www.canac.ca/canac/en/2/p/18-v-1-2-in-cordless-drill-driver/66003260',
  12: 'https://www.bmr.ca/en/dewalt-brushless-cordless-drill-driver-atomic-20v-max-1-2-001-9647.html',
  13: 'https://www.bureauengros.com/products/3135031-fr-logitech-souris-sans-fil-hautes-performances-mx-master-3s-edition-bluetooth-noire',
  14: 'https://www.canadacomputers.com/en/desktop-laptop-internal-ssds/233286/samsung-990-pro-2tb-m-2-nvme-pcie-4-0-solid-state-drive-mz-v9p2t0b-am.html',
  15: 'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-tent-6-person-1493003?variant=56879252373664',
  16: 'https://www.leevalley.com/en-ca/shop/tools/hand-tools/planes/block/47881-veritas-low-angle-block-plane',
  17: 'https://www.newegg.ca/SAMSUNG-2TB-990-PRO-NVMe-2-0/p/N82E16820147861',
  18: 'https://ca.store.bambulab.com/products/a1-mini',
  19: 'https://www.canakit.com/raspberry-pi-5-8gb.html',
  20: 'https://www.pishop.ca/product/raspberry-pi-5-8gb/',
};

const ALLOWED_HOSTS = new Set(Object.values(LISTINGS).map((u) => new URL(u).hostname));
const HOST_GAP_MS = 10_000;
const MAX_EXCHANGES = 60;
const READ_DEADLINE_MS = 150_000;
/** apps/server/src/sweep/policy.ts CHECK_REQUEST_BUDGET. */
const READ_REQUEST_BUDGET = 8;
const MARKET = { country: 'CA', currency: 'CAD', language: 'en-CA' } as const;

const out = process.argv[2];
const chosen = process.argv.slice(3).map(Number);
if (out === undefined || chosen.length === 0 || chosen.some((n) => LISTINGS[n] === undefined)) {
  console.error('usage: node lab/reread/run.ts <out-dir> <listing number>...');
  process.exit(2);
}
mkdirSync(out, { recursive: true });

// The wire: every exchange (robots.txt, redirects and retries included) is counted, held to the
// approved hosts and spaced 10 s apart per host.
const wire: { at: string; host: string; url: string }[] = [];
const lastStart = new Map<string, number>();
const real = createHttpNetwork();
const network: HttpNetwork = {
  open(context) {
    const net = real.open(context);
    return {
      lookup: (host) => net.lookup(host),
      async exchange(address, port, url) {
        const host = new URL(url).hostname;
        if (!ALLOWED_HOSTS.has(host)) {
          throw Object.assign(new Error(`not an approved host: ${host}`), { code: 'LAB_HOST' });
        }
        if (wire.length >= MAX_EXCHANGES) {
          throw Object.assign(new Error('lab allowance spent'), { code: 'LAB_ALLOWANCE' });
        }
        const wait = (lastStart.get(host) ?? 0) + HOST_GAP_MS - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        lastStart.set(host, Date.now());
        wire.push({ at: new Date().toISOString(), host, url });
        console.info(`  wire ${wire.length}: ${url.slice(0, 150)}`);
        return net.exchange(address, port, url);
      },
    };
  },
};

// robots.txt bodies are kept too: the fetcher asks them through this cache.
const robotsBodies = new Map<string, FetcherResult | { outcome: unknown; response: unknown }>();
const baseRobots = createRobotsCache({ now: Date.now });
const robotsCache: RobotsCache = {
  answer: (robotsUrl, fetch) =>
    baseRobots.answer(robotsUrl, async () => {
      const result = await fetch();
      robotsBodies.set(robotsUrl, result);
      return result;
    }),
};

const jars = new CookieJars();
const composed = createFetcher({
  network,
  jars,
  classify: classifyResponse,
  pacing: memoryPacingStore(),
  playbook: memoryPlaybookStore(),
  robotsMode: () => 'respect',
  robotsCache,
});
// apps/server/src/runtime.ts fetcherWithSessionDrop.
const fetcher = {
  async get(request: Parameters<typeof composed.get>[0]) {
    const result = await composed.get(request);
    if (dropsSession(result.outcome)) {
      const site = sessionSite(request.url);
      if (site !== null) jars.forget(site);
    }
    return result;
  },
};

/** apps/server/src/directory/storefront.ts marketPrefixOf. */
function marketPrefixOf(pathname: string): string {
  const m = /^\/([a-z]{2}(?:-[a-z]{2})?)\/[^/?#]/i.exec(pathname);
  return m?.[1] === undefined ? '' : `/${m[1].toLowerCase()}`;
}

/** apps/server/src/watches/service.ts variantOf. */
function variantOf(url: URL): Record<string, string> {
  const variant: Record<string, string> = {};
  for (const [name, value] of url.searchParams) {
    if (/^\S(?:.{0,98}\S)?$/.test(name) && value.length >= 1 && value.length <= 200) {
      variant[name] = value;
    }
  }
  return variant;
}

function slug(url: string): string {
  return url
    .replace(/^https?:\/\//, '')
    .replace(/[^a-zA-Z0-9.-]+/g, '_')
    .slice(0, 90);
}

function saveResponse(dir: string, name: string, result: unknown): void {
  const r = result as FetcherResult;
  const response = r.response;
  writeFileSync(
    join(dir, `${name}.meta.json`),
    `${JSON.stringify(
      {
        outcome: r.outcome,
        robots: r.robots ?? null,
        status: response?.status ?? null,
        finalUrl: response?.finalUrl ?? null,
        contentType: response?.contentType ?? null,
        headers: response?.headers ?? null,
        setCookies: response?.setCookies ?? null,
        bytes: response?.body.byteLength ?? null,
      },
      null,
      2,
    )}\n`,
  );
  if (response !== null && response !== undefined) {
    writeFileSync(join(dir, `${name}.body`), response.body);
  }
}

function summarise(result: ListingReadResult) {
  const methods = result.methods.map((m) => ({
    method: m.method,
    rung: m.rung,
    outcome: m.outcome.kind,
    ...(m.outcome.kind === 'no_read'
      ? { reason: m.outcome.reason, detail: m.outcome.detail, fetch: m.outcome.fetch }
      : {}),
    ...(m.outcome.kind === 'read'
      ? {
          currency: m.outcome.read.currency,
          sticker: m.outcome.read.sticker,
          availability: m.outcome.read.availability,
          variant: m.outcome.read.variant,
        }
      : {}),
    unconfirmed: m.unconfirmed,
  }));
  if (result.kind === 'read') {
    const r = result.read;
    return {
      kind: 'read',
      method: r.method,
      rung: r.rung,
      title: r.title,
      currency: r.currency,
      sticker: r.sticker,
      referenceClaimed: r.referenceClaimed,
      availability: r.availability,
      variant: r.variant,
      identifiers: r.identifiers,
      candidates: result.candidates,
      methods,
    };
  }
  return {
    kind: 'failed',
    reason: result.reason,
    detail: result.detail,
    fetch: result.fetch,
    candidates: result.candidates,
    methods,
  };
}

const records: unknown[] = [];
for (const n of chosen) {
  const listingUrl = LISTINGS[n] as string;
  const url = new URL(listingUrl);
  const dir = join(out, `${String(n).padStart(2, '0')}-${url.hostname}`);
  mkdirSync(dir, { recursive: true });
  console.info(`listing ${n}: ${listingUrl}`);
  const startedWire = wire.length;
  let k = 0;
  const bound = bindReaderGet(fetcher, {
    pageKind: 'product',
    deadline: Date.now() + READ_DEADLINE_MS,
    signal: new AbortController().signal,
    budget: createRequestBudget(READ_REQUEST_BUDGET),
  });
  const context: ReaderContext = {
    get: async (request) => {
      const result = await bound(request);
      k++;
      saveResponse(
        dir,
        `${String(k).padStart(2, '0')}-${request.rung}-${slug(request.url)}`,
        result,
      );
      console.info(`  ${request.rung} ${request.url.slice(0, 120)} -> ${result.outcome.kind}`);
      return result;
    },
    now: Date.now,
  };
  const variant = variantOf(url);
  const request: ReadRequest = {
    url: listingUrl,
    market: MARKET,
    store: {
      platform: 'unknown',
      marketPrefix: marketPrefixOf(url.pathname),
      country: null,
      baseCurrency: 'unknown',
      locale: null,
    },
    variant: Object.keys(variant).length > 0 ? { options: variant } : null,
  };
  let record: unknown;
  try {
    const result = await readListing(request, PLATFORM_READERS, context);
    record = { listing: n, host: url.hostname, url: listingUrl, request, ...summarise(result) };
  } catch (error) {
    record = {
      listing: n,
      host: url.hostname,
      url: listingUrl,
      request,
      kind: 'threw',
      error: String(error),
    };
  }
  for (const [robotsUrl, result] of robotsBodies) {
    if (new URL(robotsUrl).hostname === url.hostname) saveResponse(dir, '00-robots', result);
  }
  const exchanges = wire.slice(startedWire);
  records.push({ ...(record as object), exchanges: exchanges.length });
  writeFileSync(join(dir, 'outcome.json'), `${JSON.stringify(record, null, 2)}\n`);
  console.info(`  => ${JSON.stringify(record).slice(0, 400)}`);
}

writeFileSync(join(out, `outcomes-${Date.now()}.json`), `${JSON.stringify(records, null, 2)}\n`);
writeFileSync(join(out, `wire-${Date.now()}.json`), `${JSON.stringify(wire, null, 2)}\n`);
console.info(`exchanges on the wire: ${wire.length}`);
process.exit(0);
