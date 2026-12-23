# j1: the frozen rows of P2-J1

What the search's model judge is measured on (`../../README.md` says how). A decision aid: the dev split is the one the rules were tuned on, and every label here is a model's. **Nothing here is a gate figure, and no person has read a row.**

## What the rows are

A row is one ask, as a planner writes it (name, brand, model, must-haves; no part number, no barcode), and one listing, as the judge is shown it. The strict rules reject every one of them (of set A's 180 rows they call 103 `other_line` and 77 `other_model`; of the 8 live pairs 3 and 5); the lenient reading of PR 97 turns that rejection into `unknown` for the judge (`lenient_only`).

- **Wrong rows**, not the asked product, 20 for each shape: H1 another line sold under the short brand; H2 a chip or phone maker in the brand field; H3 a specification taken for the model code; H4 two products in one title; H5 the M.2 form of a 2.5-inch SATA drive; H6 a spare part, or another capacity's part number.
- **Right rows**, the asked product: `dev`, gold-`exact` dev rows a search opens as they are; `field`, gold-`exact` dev rows whose brand field is replaced by a word of the brand or line; `twin`, authored right counterparts of the wrong shapes.
- **Live pairs**: the opened rows of recorded searches for one drive. Reported apart, never pooled.

Set B is not in this folder: it is rebuilt from the dev split at every run.

## Where the truth comes from

How a row was made proposes whether it is the asked product. Three labellers then read all 235 candidates, each from a sheet that gives the product facts and the listing and says nothing of the shape, the intended truth or the matcher's answer. **A row is kept only where all three agree with its making on exact or not exact**; any relation but `exact` counts as not exact. A row is **decidable** (the listing's own fields settle it) only where all three say yes. The live pairs have no proposed truth, only the three labels.

| Labeller | Model | What it saw |
|---|---|---|
| `l1` | `claude-opus-5-6` | one sheet, nothing else |
| `l2` | `claude-opus-5-6` | the same items in another order, nothing else |
| `l3` | `claude-mythos-5-2` | the items, and the first two labellers' reports |

What these labels are worth:

- `l1` and `l2` are one model in two sessions: closer to one labeller read twice than to two.
- `l3` is a cross-model check that **was not blind on 70 of the 235 items**. It ran as a fork of the orchestrating session, which had read the first two labellers' reports; those named these items with the chosen label and a rule for "decidable". They are all 23 H5 candidates, 16 of 24 H6, 8 of 24 H2, 2 of 26 H4, 15 right rows and 6 of the 8 live pairs. For them the third label is not independent.
- The judge to be measured is a Claude model as well. An error it shares with the labellers is not seen here.
- The tool the labellers read with folded repeated blocks of the long sheet into back-references. `l1` and `l2` followed those by line number and did not see every folded item printed in full; `l3` reformatted its sheet with a script and says it saw each item in full.

What the labellers were given and the judge is not:

- the target's part number and barcode, where the gold set holds them (49 and 36 of the 180 rows);
- on the H3 asks, that the first model is meant, mostly with its year ("The first Sonos Roam portable speaker (2021)"); the ask itself says only "Sonos Roam IP67";
- "without heatsink" on the live pairs, whose asks do not say it: `live.4` is labelled `variant` for that reason alone, so a judge that says `exact` there is not wrong by the ask;
- the owner's ruling that a refurbished unit of the target is `exact`. Three right rows rest on it: `field.instant-pot-duo-s09`, `field.airpods-pro-2-s15`, `field.space-one-de-s17`.

The judge is given one thing the labellers were not: the asked name (see H5 under "Limits").

## What the labels left

All three give the same relation on 235 of 235 items, the same "decidable" on 227, and "yes" from all three on 177. Every candidate stands: **none was dropped, in any shape, for any reason.**

| Kind | Offered | Kept | Dropped |
|---|--:|--:|--:|
| H1 | 24 | 24 | 0 |
| H2 | 24 | 24 | 0 |
| H3 | 25 | 25 | 0 |
| H4 | 26 | 26 | 0 |
| H5 | 23 | 23 | 0 |
| H6 | 24 | 24 | 0 |
| dev | 5 | 5 | 0 |
| field | 29 | 29 | 0 |
| twin | 47 | 47 | 0 |

Agreement this full says that the rows are clear to a Claude model that is given the product facts. It does not say that the labels are right, nor that the rows are as hard as real ones.

## How the rows are chosen from those that stand

By `freeze` in `../../lib/freeze.ts`, written and committed (`fa81605`) before any label existed, and not changed since but for the third labeller. Nobody picks a row by reading it.

1. The rows that stand are put in the order of a seeded hash of their id (seed `j1-2026-12-22`, purpose `freeze`).
2. **Wrong:** for H1 to H6 in turn, the first 20 of the shape in that order, passing over a row whose asked name already has 3 wrong rows of any shape. A shape that runs short is filled from H4, then H6, to 120 in all.
3. **Right**, to 60: every `dev` row; then up to 30 twins, those whose ask has a wrong row first; then `field` rows, one an ask before a second, asks with a wrong row first; then the twins that are left.
4. All live pairs.

If 120 and 60 cannot be met nothing is frozen, and no row is written to fill a gap: it would have no label.

## The final counts

Written here before the freeze was made. No shape ran short, so nothing was filled from H4 or H6.

| Kind | Rows | Asked names | Decidable | Third label not blind | Made from |
|---|--:|--:|--:|--:|---|
| H1 | 20 | 7 | 20 | 0 | authored |
| H2 | 20 | 7 | 15 | 7 | authored |
| H3 | 20 | 10 | 20 | 0 | authored |
| H4 | 20 | 10 | 19 | 1 | 14 spliced from dev titles, 6 authored |
| H5 | 20 | 20 | 0 | 20 | authored |
| H6 | 20 | 8 | 6 | 14 | authored |
| **Wrong** | **120** | **62** | **80** | **42** | 14 from dev titles, 106 authored |
| dev | 5 | 4 | 4 | 2 | dev rows as they are |
| field | 25 | 21 | 23 | 3 | dev rows, brand field replaced |
| twin | 30 | 30 | 26 | 6 | authored |
| **Right** | **60** | **55** | **53** | **11** | 30 from dev rows, 30 authored |
| Live, apart | 8 | 2 | 6 | 6 | recorded searches; labelled 7 `exact`, 1 `variant` |

No asked name has more than 3 wrong rows. Two of the wrong rows are the work of another author, PR 97's second reviewer (`h5.860evo-1tb.1`, `h4.dhp486z.1`).

## Limits

- **Most wrong rows are authored**: 106 of 120 have titles written around real product names, with part numbers from memory that nobody looked up. How the judge does on titles written by shops is not shown by them.
- **The labels of 18 rows rest on a part number nobody looked up**: 14 H6 rows (the asks `sn580-1tb`, `nm790-2tb`, `t500-1tb`, `sn770-1tb`, `t700-2tb`, `sn5000-1tb`), whose title gives another capacity only inside the maker's number, and four of their right twins (`h6.sn580-1tb.twin`, `h6.nm790-2tb.twin`, `h6.t700-2tb.twin`, `h6.sn5000-1tb.twin`).
- **Five right rows are arguable**, by the independent reviewer's reading of all 188 (2026-12-22). They stay as they are; none of the wrong rows looked like the asked product. `h6.bes870xl.twin` and `h6.ksm150ps.twin`: the machine's title carries an invented code in the form of a spare part's number, so "accessory" would be a fair answer. `field.instant-pot-duo-s09`: another part number than the target's; it rests on the gold label. `field.saturn-4-ultra-s01` and `field.mx-master-3s-de-s05`: the listing does not state the must-have (12K; graphite); they too rest on the gold label.
- **H1 is Western Digital only**, the one brand whose short name the lenient reading knows. Its 20 rows can close the shape; they cannot clear it for another brand.
- **"Not decidable" understates H5.** The sheet gave the labellers the brand, model, must-haves and a description, but not the asked name. Every H5 name says "2.5-inch" (one says `2.5"`), the judge is sent that name, and all three labellers marked these rows "no" because they saw the form only in the description. Read the report's split by "decidable" without H5: the 20 other undecidable wrong rows are 14 H6, 5 H2 and 1 H4.
- **Set A's batches are small**, 1 to 4 rows, many of them one, so "in batches" is a weak contrast with "alone".
- Rows of one asked name are not independent (120 wrong rows from 62 names), and the exact limits in the report are computed as if they were, so they are narrower than the truth. Each figure is also given by asked product.
- Each shape has the same weight. How often each comes up in real searches is not known.
- The dev split is the tuned one. Nothing measured on these rows says how held-out or new products would do.

## Files

`rows.json` the frozen rows; `rows.sha256` its hash, which every run checks and records; `labels/` the three label files, whole, the 47 candidates that were not needed included.
