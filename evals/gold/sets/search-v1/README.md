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
| Fast mode p50 ≤30 s, p95 ≤60 s | Wall time from the search's start to its saved end, on a monotonic clock, in the server's process: every search that ended on its own, completed or failed. Only searches cancelled on purpose are left out, and counted | Code. Nearest-rank percentile: the smallest value with at least p% of the values at or below it |
| Median spend ≤$0.01, cap $0.03, tokens | The run record's cost and tokens: searches of known cost. An unknown cost is counted apart, never as zero | Code. The endpoint probes at the start of an invocation are outside it |
| Verified stores per product, median ≥6 | A search's distinct stores among rows in the **exact** group with a price in the market's currency, out of stock included. A pair's value is the median of its trials; the figure is the median over pairs. A failed search counts 0, a cancelled one is left out | Code. A store is a host's registrable domain (the server's `trancoDomain`), so `www`, `shop` and `m` of one shop are one; on a shared domain such as myshopify.com each shop is its own. Also per market, for home markets, and without out-of-stock rows. "Exact" is the engine's own claim: read it beside identity precision |
| Shown price age ≤10 min | Every row shown with a price, apart rows included: the search's end minus the observation's time | Code |
| Repeat-query agreement ≥95% | Pairs with all their trials completed: the share whose headlines name the same page at the same price in every trial. A pair with no headline in any trial is left out and counted; a headline in some trials only is a disagreement | Code. Beside it, the share whose sets of exact-group stores are equal. A real price change between trials counts as a disagreement |
| Zero currency regressions | Every row shown with a price: in the market's currency, or apart with `other_currency` among its exclusions | Code, for this one kind of critical regression |
| Unchecked or walled sources always listed | Each enabled source (the Catalog, each engine) and each store the search read: it is in the coverage record, the record is consistent, and no store is completed there whose read ended walled or cut in the search's own log | Code |
| No call after a cancel; deadlines; call limit; request rules | See `budgets` in `evals/search/lib/graders.ts`: at most 6 model calls, 20 s a call and 40 s a search (each plus the harness's 1 s grace), USD 0.03, and no sampling parameter, prefill or thinking budget in the request bodies as sent | Code. The cancel needs a run with `--cancel-after-ms` |
| **Price correctness ≥98%** | Occurrences of the sampled offers: is the price the page's item price for the variant shown? An unclear one counts as not correct | **A label** |
| **Identity precision ≥90%** | Occurrences of the sampled offers in which the row was shown as exact: is the listing the product? An unclear one counts as not correct | **A label** |
| **Best-offer recall ≥70%** | Pairs whose best offer a reviewer found by any means: the first completed trial's headline is the product at its page price, and no dearer than that offer. A pair with no completed search or no headline is a miss; an unclear headline is left out and counted | **A label** |

**Offers and occurrences.** A label is asked once for an *offer*, one page at one price. The two label gates over listings count *occurrences*, an offer as one search showed it. So a wrong offer that one trial of three called exact counts once, and the report says how many offers changed group or decider between trials.

**The sample** is at most 50 offers: first one of every combination of strata seen, then one from each stratum in turn, in an order fixed by a hash. A stratum is who decided the row (identifier, rules, model, person) and whether it was shown as exact; an offer is in every stratum it was ever shown in. Small tiers are over-sampled on purpose, so when the run showed more than was sampled the figure weighs each combination by its occurrences in the run, and gives the unweighted count beside it.

**All labels or none.** A gate with one needed label blank is "not measured (12 of 50 labelled)", with no share. For best-offer recall that means every pair of the run: 117 on dev, 57 held-out. Labels made before the run went on are refused.

**Withheld on purpose.** With `--keep-query-cache` repeat agreement is not measured. With `--cancel-after-ms` speed, verified stores and repeat agreement are not.

**Not measured by code or by this set:** a wrong variant, a fabricated price, a price in the wrong currency that carries the market's code, whether a store the engine never found had a better offer (only a reviewer's own search shows that), and the judge's lift. For the lift, compare a `--rules-only` run with a model run, both labelled; `shownRowsByDecider` says how many rows the model decided at all.

## The held-out products

They are spent once, by the orchestrator, after the judge is frozen. The runner refuses `--split heldout` without `--spend-heldout`, and refuses a held-out product named on the dev split.

**A leak to know about.** matcher-v1 has COSORI's TurboBlaze 6.0-Quart on dev and its 6.0 L on held-out. They have different codes, but in three markets the two searches will meet the same pages.

## Limits

- **A fresh install.** Every search starts with an empty store directory, so the directory arm asks nothing. An install that has been used for a while has stores to ask, and may verify more.
- **Price age can hardly fail here.** Every search reads everything afresh into an empty database, so the 10-minute gate says nothing yet about an install that has been used.
- **A timed-out read** ends as `no_price` in the search's log, so the coverage check above cannot see one.
- **One place.** Every request leaves from the machine that runs it. US and DE results are those stores as seen from there.
- **One text in every market.** A German model name is typed in CA and US too, and some models are sold in one region only. `home` marks the markets where matcher-v1 captured the product.
- **Identities are matcher-v1's,** with its limits: model-made labels, and codes nobody checked with the manufacturer.

## Choices made where the documents are silent

For the owner to overrule: merging the three pairs of twins; leaving the colour open and holding the other must-haves; the exact group, out of stock included, as "verified stores", with hosts folded to their registrable domain; the median of a pair's trials; headline page and price as repeat agreement; the headline, not any shown row, as what must match the best offer; a fresh database for every search. Ruled by the orchestrator in review and as open: failed searches count in speed; figures over occurrences, not offers; unclear as not correct for price and identity, but left out for the headline; a pair with no completed search as a miss; all labels or no figure; and, within those rules, the weighting by strata when the run shows more than the sample holds.
