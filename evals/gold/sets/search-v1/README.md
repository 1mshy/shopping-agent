# Gold search set search-v1

The search set of S§5.16: "the same products across three countries, run live on demand". It says what is typed, in which market, and what each Phase 2 gate means when `evals/search` measures it. **The owner has not ruled on these definitions yet**; the choices made where the documents are silent are listed at the end.

`queries.json` is generated (`evals/search/build-set.ts`) from matcher-v1's `products.json` and `split.json`, and a test fails when it is not what they give. Do not edit it by hand.

## The queries

**Products:** matcher-v1's, split unchanged: a product is held-out here exactly when it is there. matcher-v1 lists three items twice, once per country (WH-1000XM5, MX Master 3S, Raspberry Pi 5 8 GB). In three markets each pair would be the same search twice, so a pair is one product here, under the first id, with the identity captured in each market where there is one (`identityFrom`).

**Markets:** CA (CAD, en), US (USD, en), DE (EUR, de). Plan P0 workstream 4 names "CA, US, and one EU country, e.g. DE", and matcher-v1 was captured in these three.

| | Products | (product, market) queries | Searches at 3 trials |
|---|--:|--:|--:|
| dev | 39 | 117 | 351 |
| held-out | 19 | 57 | 171 |
| all | 58 | 174 | 522 |

**The query rule** (`queryText` in `evals/search/lib/set.ts`), the same for every product and market:

1. the brand (unless the model begins with it) and the model, brackets taken off;
2. then each must-have whose value is a measure, a figure with its unit ("2 TB", "1.75 mm"), up to an opening bracket, unless the text already holds it.

Nothing else is typed: no colour, no MPN or GTIN, no kit, edition or configuration. So `Samsung 990 PRO` with `capacity: 2 TB` and `heatsink: without heatsink` is typed "Samsung 990 PRO 2 TB". The rule gives some clumsy texts ("Anker 737 Power Bank PowerCore 24K 24,000 mAh") and they are kept: correcting one by hand would tune the set.

**What counts as the product.** A listing is judged against `identity`, with one release: a must-have named in `leftOpen` (the colour) may have any value, because the query does not ask for one and S§5.4 groups colours without asking. Every other must-have holds although the query does not say it: by S§5.4's rulings a combo, an edition or a heatsink the asked name does not mention is a variant.

## What each gate measures

A *search* is one (product, market, trial). A *pair* is one (product, market). Every figure is reported with its n and is "not measured" when n is 0. The report states no pass or fail.

| Gate (S§6, plan P2) | Measured on | Graded by |
|---|---|---|
| Fast mode p50 ≤30 s, p95 ≤60 s | Wall time from the search's start to its saved end, on a monotonic clock, in the server's process, over every search that ended on its own. One that did not complete ranks after every completed one, however fast it failed; when the percentile falls on it the figure is "did not complete". Only searches cancelled on purpose are left out, and counted | Code. Nearest-rank percentile: the smallest value with at least p% of the values at or below it. Beside it, the number not completed and the percentiles over completed searches only |
| Median spend ≤$0.01, cap $0.03, tokens | The run record's cost and tokens: searches of known cost. An unknown cost is counted apart, never as zero | Code. The endpoint probes at the start of an invocation are outside it |
| Verified stores per product, median ≥6 | A search's distinct stores among rows in the **exact** group with a price in the market's currency, out of stock included. A pair's value is the median of its trials; the figure is the median over pairs. A search that failed or could not be recorded counts 0, a cancelled one is left out | Code. A store is a host's registrable domain (the server's `trancoDomain`), so `www`, `shop` and `m` of one shop are one; on a shared domain such as myshopify.com each shop is its own. One brand under `brand.ca`, `brand.com` and `brand.myshopify.com` still counts as three, and shops on a shared host that list does not know (bigcartel, mybigcommerce, ecwid, jimdosite) fold into one. Also per market, for home markets, and without out-of-stock rows. "Exact" is the engine's own claim: read it beside identity precision |
| Shown price age ≤10 min | Every row shown with a price, apart rows included: the search's end minus the observation's time | Code |
| Repeat-query agreement ≥95% | The share of pairs whose headlines name the same page, its link folded as below, at the same price in every trial. A pair with a trial that did not complete is a disagreement, and so is a headline in some trials only. Left out and counted: a pair with no headline in any trial, and one whose trials are not all recorded yet | Code. Beside it, the share with links compared as stored, and the share whose sets of exact-group stores are equal. A real price change between trials counts as a disagreement |
| Zero currency regressions | Every row shown with a price: in the market's currency, or apart with `other_currency` among its exclusions | Code, for this one kind of critical regression |
| Unchecked or walled sources always listed | Each enabled source (the Catalog, each engine) and each store the search read: it is in the coverage record, the record is consistent, no store is completed there whose read ended walled, cut or failed in the search's own log, and a failed read's reason is among its store's `readFailures` | Code |
| No call after a cancel; deadlines; call limit; request rules | See `budgets` in `evals/search/lib/graders.ts`: at most 6 model calls, 20 s a call and 40 s a search (each plus the harness's 1 s grace), USD 0.03, and no sampling parameter, prefill or thinking budget in the request bodies as sent | Code. The cancel needs a run with `--cancel-after-ms` |
| **Price correctness ≥98%** | *Offers*: a page at one price, shown in any trial, in any group. Is it the page's item price for the variant shown, as the store stated it when it was read? An unclear one counts as not correct | **A label** |
| **Identity precision ≥90%** | *Listings*: a page, whatever its prices, that any trial showed as exact, with a price or without. Is it the product? An unclear one counts as not correct | **A label** |
| **Best-offer recall ≥70%** | Pairs whose best offer a reviewer found by any means: trial 1's headline is the product at its page price (as when it was read), and no dearer than that offer. A pair whose trial 1 did not complete, or had no headline or an unclear one, is a miss, whatever the later trials showed | **A label** |

**A page** is a link after two folds. The engine's own listing key drops `utm_*`, `fbclid`, `gclid`, `ref`, `ref_`, `tag` and the fragment, and sorts the parameters. On top of it, the eval drops every other parameter the product knows to track a visit (`isTrackingParameter` in `packages/core/src/matching/tracking.ts`: ad click ids such as `msclkid`, Google's `srsltid`, Shopify's `_pos`, `_sid` and `pr_rec_id`, `spm`). It adds no parameter of its own. The eval's own folds are of the rest of the link: a trailing slash and a leading `www.` go, and a Shopify `/collections/<x>/products/<y>` is read as `/products/<y>`. Every other parameter stays, because it can be another item (`variant` is). A page reached under two forms this does not know (`http` and `https`, say, or an unlisted tracking parameter) still counts twice, which can move a figure either way. So does a plain page and the same page with `?variant=`, when one trial found the one and another trial the other: they may be one item, but the recorded link does not say which variant a plain page was read as, so they are not folded. `listingsDifferingOnlyInTheirQuery` in the report counts these cases: `links`, the links (scheme, host and path, in one pair) that hold more than one listing; `listings`, how many listings those hold; `ofListings`, all listings of the run. Two real variants of one page are in it too, so `listings` less `links` is the most that can be counted twice this way, not the number that is. Repeat agreement compares the same folded page. The figure with links compared as stored is printed beside it, so what the fold adds can be seen.

**As it was read.** A label is given hours after the search, and a shop may have changed its price since. So the runner keeps what each store answered, and the reviewer judges the price against that and not against the page of the day (`evals/search/README.md`, "Labelling"). It is the same question without the error of a price that moved in between. What the kept answer cannot show: a price a script draws after the page has loaded, a price shown to a browser only, and, where only the shop's product data was read, what the page itself said. **Open, for the owner:** what the label is when the product data stated the price and the visible page asked another, and whether a yes may rest on product data alone. A price none of whose answers were kept can only be judged by the page of the day; the report counts those.

**Listings and offers.** Each is counted once in a run for its pair, however many trials showed it. So a page whose price moved between three trials is one listing and three offers, and a page wrongly shown as exact in one trial of three is one wrong listing. The report says how many listings changed group or decider between trials.

**The samples.** Each of the two gates has its own simple random sample of its units, without replacement, in an order fixed by a hash of the run id and the unit. The sizes are `--identity-sample` and `--price-sample`, a number or `all`, 50 by default. The review file asks the relation and every price of each listing it holds, so that what is asked does not say what the engine called exact, and a label outside a gate's sample is not counted. The sizes are to be written down before the run: a size chosen after seeing labels, larger or smaller, voids the limit below (`evals/search/README.md`, "Labelling"). A table of right and wrong by who decided the row (identifier, rules, model, person) is printed beside each figure. It describes the sample and is no gate.

**Plain share or estimate.** When every unit of a gate is labelled, the figure is the plain share. Otherwise it is an estimate, the sample's share, with an exact lower limit, and **the gate is read on the lower limit**. The limit is the exact one-sided 97.5% hypergeometric one: the smallest number of right units the run could hold and still give a sample at least this good with a probability above 0.025. A run below a gate passes it by luck at most once in 40.

**How many labels a gate needs.** The fewest labels whose limit reaches the gate when every one is right; one wrong label raises the number.

| Units in the run | Identity precision ≥0.90 | Price correctness ≥0.98 |
|--:|--:|--:|
| 100 | 28 | 71 |
| 200 | 31 | 104 |
| 350 | 33 | 128 |
| 400 | 33 | 134 |
| 800 | 34 | 155 |
| 1,500 | 35 | 167 |

**Fifty labels cannot establish 0.98** in a run of 60 offers or more, even with all of them right. They can establish 0.90: of 400 listings, 50 right labels give 0.935, and 49 of 50 give 0.90 exactly.

**All labels or none.** A gate with one needed label blank is "not measured (12 of 50 labelled)", with no share. For best-offer recall that means every pair of the run: 117 on dev, 57 held-out. Labels made before the run went on are refused, and so are labels of a run whose exact listings are no longer the same ones.

**Withheld on purpose.** With `--keep-query-cache` speed and repeat agreement are not measured. With `--cancel-after-ms` speed, verified stores and repeat agreement are not.

**Not measured by code or by this set:** a wrong variant, a fabricated price, a price in the wrong currency that carries the market's code, whether a store the engine never found had a better offer (only a reviewer's own search shows that), and the judge's lift. For the lift, compare a `--rules-only` run with a model run, both labelled; `shownRowsByDecider` says how many rows the model decided at all.

## The held-out products

They are spent once, by the orchestrator, after the judge is frozen. The runner refuses `--split heldout` without `--spend-heldout`, and refuses a held-out product named on the dev split.

**A leak to know about.** matcher-v1 has COSORI's TurboBlaze 6.0-Quart on dev and its 6.0 L on held-out. They have different codes, but in three markets the two searches will meet the same pages.

## Limits

- **A fresh install.** Every search starts with an empty store directory, so the directory arm asks nothing. An install that has been used for a while has stores to ask, and may verify more.
- **Price age can hardly fail here.** Every search reads everything afresh into an empty database, so the 10-minute gate says nothing yet about an install that has been used.
- **A failed store read that is not a wall** (timed out, a network error, an HTTP error) ends as `failed` with its reason in the search's log since P2-F7, and the coverage check above reads it. A run recorded before that shows such a read as `no_price`, as a page with no price, and the check cannot see it there.
- **One place.** Every request leaves from the machine that runs it. US and DE results are those stores as seen from there.
- **One text in every market.** A German model name is typed in CA and US too, and some models are sold in one region only. `home` marks the markets where matcher-v1 captured the product.
- **Identities are matcher-v1's,** with its limits: model-made labels, and codes nobody checked with the manufacturer.

## Choices made where the documents are silent

For the owner to overrule: merging the three pairs of twins; leaving the colour open and holding the other must-haves; the exact group, out of stock included, as "verified stores", with hosts folded to their registrable domain; the median of a pair's trials; headline page and price as repeat agreement; the headline, not any shown row, as what must match the best offer; a fresh database for every search.

Ruled by the orchestrator in review, and as open:

- a search that did not complete ranks after every completed one in speed, and one that could not be recorded counts as not completed everywhere;
- what counts as one page (above), for a listing and for a headline in repeat agreement: a tracking parameter that changes between trials is not another offer;
- identity precision over listings (pages), exact rows with no price included, and price correctness over offers (a page at a price), each counted once however often it was shown;
- a pair with a trial that did not complete as a disagreement in repeat agreement;
- unclear as not correct in all three label gates;
- trial 1's headline for best-offer recall, and a miss when trial 1 did not complete;
- all labels or no figure;
- two simple random samples, 50 by default, with the gate read on an exact lower limit when not everything is labelled, which 50 labels cannot meet for price correctness (above).
