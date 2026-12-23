# j1: the frozen rows of P2-J1

What the search's model judge is measured on (`../../README.md` says how). A decision aid: the dev split is the one the rules were tuned on, and every label here is a model's. **Nothing here is a gate figure, and no person has read a row.**

## What the rows are

A row is one ask, as a planner writes it (name, brand, model, must-haves; no part number, no barcode), and one listing, as the judge is shown it. Each was `unknown` to the strict rules and opened for the judge by the lenient reading of PR 97 (`lenient_only`).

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
