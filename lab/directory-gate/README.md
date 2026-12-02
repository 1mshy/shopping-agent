# Directory gate

The Phase 1 exit gate "directory comparison" (`docs/plan.md`): verified stores per product and identity precision (matcher tiers 1-2 only), on the 40 development products and, once, on the 20 held-out products. The preregistration in `docs/orchestration.md` ("Directory gate preregistration") is binding; this directory implements it.

| File | What |
|---|---|
| `sample.ts` | The frozen inputs: the 40 development products (SHA-256 order, `wh-1000xm5` left out), the approved storefronts and their markets, the store sample rule, the query rule. Pure; `--write` and `--check` |
| `sample.json` | The store sample the rule gives, committed. The run records its SHA-256 |
| `run.ts` | The measurement: the server's own name lookup and read per product and store. Resumable |
| `report.ts` | The report and the label sheet, from the saved records only |

## What is measured

For each product of one side, on each of its sample stores (at most four, all in the product's market):

1. A name watch is created by the server's watch service with the query `<brand> <model>` (the model alone when it already starts with the brand). No must-have value, MPN or GTIN is added: a typed name's lookup sends the watch's input and nothing else.
2. The store is fingerprinted (`createStoreDirectory().fingerprint`), passed or refused by discover.ts's shop gate, and searched with `searchStoreRoutes` (UCP, then platform search or a store adapter, then declared SearchAction and OpenSearch templates) under the server's per-store budget of 5 requests. The first two results, in the route's order, are taken (discover.ts `slice(0, 2)`).
3. The watch's lookup (`runLookup`) links those results as it links any discovery results: it judges each search result and links it `tracked` (exact) or as a candidate.
4. Each linked page is read once by the sweep's check (`checkListing`: the reader ladder, budget 8, the default-variant rule, the observation, and `recordReadIdentity`). The page's verdict is the one that read recorded: the matcher on the page's own title, brand, MPN, GTIN and options. A page linked as a candidate is set to `tracked` just before its read, because the sweep reads only tracked listings; `roleAtLookup` keeps what the lookup decided.

A store is **directly verified** for a product when one of its read pages has its own verdict `exact`. A page whose read decided nothing has no verdict and is not verified.

Where this differs from the running server: `createDirectoryDiscovery` is not called as a whole (it would pick up to 15 stores from the database, share one 60 s deadline that the 10 s pacing exhausts, and look registrations up on rdap.org, which is not approved); its RDAP enrichment and its `search_route` write are left out; deadlines are the server's plus 10 s per budgeted request. `run.ts`'s header has the details.

### Each product is measured on its own

Each product has its own server database, `products/<id>.db`. It holds that product's watch, listings, verdicts, checks and observations, and its own copy of the store rows, taken from the run's directory once the product's stores are fingerprinted.

The run's `state.db` holds only per-host state:

- the store rows with their fingerprint cache (one fingerprint per store per run);
- the fetcher's pacing and playbook.

The robots.txt cache and the cookie jars live in the one fetcher. A server shares all of these across watches too, and none of them carries anything of a product.

This does not change what the product does for a single watch. A product's lookup and reads run exactly as on a server that has the directory and no other watch. Isolation only removes what another product left behind.

**Why (the first frozen run, 2026-12-01, tag `p1-gate-freeze`).** The watch service returns the existing watch for the same input. `mx-master-3s` (CA) was given the watch of `mx-master-3s-de`, which had the same query and whose lookup had already run, so its two staples.ca results were never linked or read.

**Checked for the same kind of leak**, now isolated per product:

- the watch (same query, in any market);
- a listing by URL: with the same query on the same store, the second product would have read the first's listing, with its adopted title, SKU and identifiers, and its prices, so the default-variant rule refuses a default pick on a listing with history;
- the verdict cache (keyed by the query's spec fingerprint and the listing);
- the lookup lease;
- store facts learnt by reads: platform from a direct read, `is_shop` from a priced read, read route, last read time. A later fingerprint uses the direct-read platform.

The in-memory maps the harness keeps per read (`reads` by URL, `sweepLogs` by listing id) are cleared before each read, and products run one after another.

## Store sample

Rule (in `sample.ts`, frozen with `sample.json`): a storefront's market is the market it was approved for. The 20 storefronts of the approved 48-hour sample are Canadian (each is its approved listing URL's host and market prefix); www.bestbuy.com and www.homedepot.com are the US sites; www.alternate.de and www.notebooksbilliger.de are the German sites. A storefront is market-appropriate when its country is the product's country. Per product, those are ordered by the hex SHA-256 of `<product id>\n<storefront host>` and the first four taken.

| Country | Approved storefronts | Stores per product | Development products | Held-out products |
|---|--:|--:|--:|--:|
| CA | 20 | 4 | 16 | 8 |
| US | 2 | 2 | 13 | 5 |
| DE | 2 | 2 | 11 | 7 |

No other host is added. The order looks at nothing a store sells, so a Canadian product is often searched on stores that do not carry its category (`anker-737` is not searched on anker.com); the directory itself knows no categories either.

**Why not the product's own order** (the orchestrator's pre-freeze decision, 2026-12-02, made before any search result existed; the smoke read no page). `createDirectoryDiscovery` (`apps/server/src/directory/discover.ts`) does not order stores by the query at all. It searches first the stores of the watch's gone listings (`preferStores`: none for a new name watch). Then it searches every other store row that is not blocked and is in the market's country or has no country, ordered by:

1. country equal to the market's;
2. `is_shop = yes` first;
3. most recent successful read (`last_ok_at`);
4. row id.

It takes 15 stores in all, three at a time. Nothing in that order looks at the query, a category, the platform, the trust tier or Tranco. On a fresh install every row is `is_shop = unknown` with no read, so the order is the row id: the order in which the stores were imported, which the operator chooses. After that it depends on what earlier fingerprints and reads left behind. Its "first four" is therefore arbitrary, or depends on install state, so the hash rule stays. Running the product's own choice whole would also break the preregistered cap of four stores: for a CA name it would search 15 of the 20 Canadian storefronts.

Hosts that may be contacted: each storefront's host and its name without `www.` (one site). Nothing else is resolved or contacted; a redirect elsewhere fails before it is sent and is logged in `refused.jsonl`.

## Caps, and where they are enforced

| Cap | Where |
|---|---|
| Approved hosts only | `run.ts` `createWire`: the DNS lookup and the exchange refuse any other host |
| At most 4 stores per product | `sample.ts` `storesFor`; `runGate` refuses a sample product with more |
| At most 2 pages per store and product | `run.ts` `PAGES_PER_STORE`: only the first two results are linked and read |
| Server search budget, 5 per store | `searchStoreRoutes` with `createRequestBudget(STORE_SEARCH_MAX_REQUESTS)`, as discover.ts |
| Fingerprint, 6 exchanges | the server's `fingerprintStore` wire budget |
| Read budget, 8 per page | the sweep's `CHECK_REQUEST_BUDGET` |
| Request cap over the output directory | `createWire`: every exchange counts (robots.txt, redirects, the fetcher's own retries); past the cap an exchange is refused and the run stops |
| 10 s between exchanges with one site | `createWire`: one exchange per site at a time, starts at least 10 s apart, also across a resumed run |
| robots.txt respected | the fetcher's `robotsMode: () => 'respect'` |
| No retries | each step runs once; only the fetcher's own behaviour (address retries, pacing) applies |

A step cut short by the cap or by Ctrl-C is not recorded, and a store fingerprint it cached is put back; a rerun repeats only that step.

## Request arithmetic

Worst case per (product, store), in budgeted requests: fingerprint 6 + search 5 + two reads of 8 = **27**. A redirect followed inside a search or read request is an extra exchange outside the request budgets (at most 10 per request); the directory's request cap counts it. A fingerprint is cached per store and market (30 days when complete, 15 minutes when not), so the usual count is lower.

| Side | (product, store) pairs | Worst case | Suggested `--max-requests` |
|---|--:|--:|--:|
| Development, 40 products | 16 × 4 + 13 × 2 + 11 × 2 = 112 | 3,024 | 3,100 |
| Held-out, 20 products | 8 × 4 + 5 × 2 + 7 × 2 = 56 | 1,512 | 1,600 |

Wall time at 10 s per site: a product's stores are different sites and run in parallel (`--concurrency 4`, the default), so a product takes at most 27 × 10 s = 4.5 min plus response times. Worst case: development 40 × 4.5 min = **3.0 h**, held-out 20 × 4.5 min = **1.5 h**. With `--concurrency 1`: 112 × 4.5 min = 8.4 h and 56 × 4.5 min = 4.2 h. Keep the machine awake and on power for the run (`caffeinate -dimsu` on macOS).

## Procedure, in order

1. **Smoke** (done in the unit that built this): at most 3 development products, the first three in hash order, 60 requests in all.
   ```sh
   node lab/directory-gate/run.ts dev --out lab/out/gate-smoke --max-requests 60 --products mx-master-3s-de,sn850x-2tb,anker-737 --concurrency 1
   node lab/directory-gate/report.ts --out lab/out/gate-smoke
   ```
2. **Freeze.** On the merged commit, with a clean tree: `node lab/directory-gate/sample.ts --check` must pass. Note the commit SHA. Each run writes `manifest.json` in its output directory with that commit (`gitHead`), whether the tree was dirty, the SHA-256 of `sample.json` as committed, and each invocation; a resumed run under another commit or sample is refused.
3. **Development run**, all 40:
   ```sh
   node lab/directory-gate/run.ts dev --out lab/out/gate-dev --max-requests 3100
   ```
   If it stops (cap, Ctrl-C, sleep), run the same command again: it resumes and sends nothing already answered.
4. **Held-out run, once**, on the same commit as the development run:
   ```sh
   node lab/directory-gate/run.ts held_out --out lab/out/gate-heldout --max-requests 1600 --expect-commit <frozen sha>
   ```
   It refuses a dirty tree, another commit and `--products`. Rerun it only to complete a stopped run, never to redo a step.
5. **Labelling.** For each side: `node lab/directory-gate/report.ts --out <dir> --sheet <dir>/label-sheet.json`. A labeller other than the one who ran the gate fills `verdict` (`correct`, `wrong`, `cannot_tell`) and `note` on each row from the identity and the page's stated facts and URL (opening the URL is allowed). The sheet does not show the matcher's rule or tier.
6. **Report.** For each side: `node lab/directory-gate/report.ts --out <dir> --labels <filled sheet>`. Without `--labels` the report prints the exact predictions and says the correctness column is unfilled.

## What "frozen" forbids

From the freeze (step 2) until the held-out report (step 6): no change to `apps/**`, `packages/**`, `lab/directory-gate/**`, `sample.json` or the gold set; no choice of products, stores, queries or caps other than the rule's; no deleting, editing or redoing a record; no second held-out run; no tuning of the matcher or the directory in view of any result. A change found necessary ends the measurement: it is reported, and a new freeze starts both sides again.

## Smoke, 2026-12-02: the product's path is blocked

Commit `e573679`, sample SHA-256 `ebd0e814…81d7c`, `lab/out/gate-smoke/` (git-ignored). Products `mx-master-3s-de`, `sn850x-2tb`, `anker-737` (the first three in hash order), cap 60, `--concurrency 1`. **23 exchanges, all on approved hosts, none refused by the allow-list; 0 of 10 store searches ran, 0 pages read, 0 verified stores for each product.**

| Site | Exchanges | Answers | Where the fingerprint stopped |
|---|--:|---|---|
| notebooksbilliger.de | 6 | robots 200; home, suggest probe, `/.well-known/ucp`, sitemap, llms.txt all 404 | Every probe 404 (an Akamai-served "Seite wurde nicht gefunden" page, with `_abck`/`bm_sz` cookies): no shop evidence, skipped |
| alternate.de | 2 | robots 200, home 200 (170 KB) | The Shopify suggest probe `/search/suggest.json` is disallowed by robots (`Disallow: *.json`): `refused_by_policy robots` |
| cdw.ca | 2 | robots 200, home 200 (239 KB) | The same probe, disallowed by `Disallow: /search/`: `refused_by_policy robots` |
| anker.com (`/ca/`), ca.store.bambulab.com, rona.ca (`/en`, after a 308), londondrugs.com, visions.ca, sail.ca (`/en-ca/`) | 2 each (rona 3) | robots 200, home 200 | The home page is larger than the fingerprint's 512 KiB body cap: `refused_by_policy body_size` |

The reasons were confirmed offline by replaying the saved exchanges through the same fetcher (`lab/out/gate-smoke/replay.ts`). The second search of ca.store.bambulab.com (for `anker-737`) used the fingerprint cached 15 minutes earlier and sent nothing.

The cause is in the product, not the harness: `packages/sources/src/directory/fingerprint.ts` (the `probe` function) stops every later probe after any `refused_by_policy`, including a robots disallow of one probe's path and a home page over the body cap. The store is then `is_shop = unknown` with an incomplete probe, and discover.ts counts its lookup failed and never searches it. A running server does the same: the body cap applies in every robots mode, and under `respect` (required here) the `/search/` and `*.json` disallows that most stores publish end the fingerprint at the platform probe. Measured now, the gate would report almost only zeros, and they would measure this defect, not the directory's search or the matcher. The smoke records were written before the gate labels were renamed (`shop_unknown` is now `fingerprint_incomplete`, `not_a_shop` is `shop_unconfirmed`) and before each step's fetcher answers were recorded (`fetches`).

## Output directory (git-ignored, under `lab/out/`)

`manifest.json`; `state.db` (the run's directory and fetch state); `products/<id>.db` (each product's own server database); `wire.jsonl` (one line per exchange as it starts) and `wire/<seq>.json` and `.body` (status, headers and body as received); `refused.jsonl` (hosts refused, never contacted); `records/<product>/product.json`, `store-<n>-<host>.json`, `page-<n>-<k>-<host>.json`. A store record holds the fingerprint, the shop gate (`searched`, `fingerprint_incomplete`, `shop_unconfirmed`, `not_fingerprinted`), the search and every fetcher answer of the step (`fetches`, with refusal reasons); a page record holds the check's outcome, the read, the facts given to the matcher, the verdict and its fetches.
