# evals/judge

P2-J1: how often the fast search's model judge errs on the rows the title rules open for it (PR 97), and what it makes of rows the rules call `exact` with no identifier behind them. Design and decision rules: the unit's design note of 2026-12-22, accepted by the orchestrator the same day. **Status: the rows are labelled and frozen (`sets/j1/README.md`); no model call has been made.**

Everything here is dev split, tuned-on and labelled by models: a decision aid, never a gate figure.

## What is judged

| Set | Rows | Truth |
|---|---|---|
| A, wrong | 120 opened rows that are not the asked product, 20 for each shape H1 to H6 of PR 97's first review, at most 3 of one asked name | how the row was made, kept only if three labellers agree on exact or not |
| A, right | 60 opened rows that are: the dev rows a search opens, authored twins, and gold-exact dev rows whose brand field is replaced by a word of the brand or line | the same |
| B | the 82 dev rows that are `exact` by title rules alone (planner-shaped: no MPN, no GTIN; must-haves kept), sent with their product's 93 `unknown` rows as a search would send them | the gold labels |
| Live | the opened rows of two recorded searches, 8 name-and-page pairs of one drive | the three labellers; listed, never pooled |

H4 is spliced from real dev titles, and authored where those run out. The other shapes are authored (`lib/shapes.ts`): real product names from memory, invented titles, unchecked part numbers. A row the search's matcher does not open is left out by the builder.

Three rows are the work of another author: the opened pairs R091 (H5), R166 and R396 (H4) of the generator PR 97's second reviewer wrote (`860evo-1tb`, `u2723qe`, `dhp486z`; the row's `source` says so). They go through the same labellers; two of the three were frozen.

What the live record lacks: brand, MPN and GTIN. Two shops' brand field is assumed to be "WD", as in the P2-M1 diagnosis.

## How it is judged

`lib/step.ts` calls the server's own judge step (`createSearchModels`), so the prompt, the ladder, the repair, the effort and the caps are the product's. A test runs the real pipeline on the same rows and compares the two model requests. Every batch gets a new database, so the verdict cache answers nothing.

`lib/selection.ts` asks the server's own search service which rows of a batch it would send its judge and in what order: a scripted web answer and scripted pages, no network, no model. The plan takes its batches from that, so a change of the pipeline's selection or order needs no edit here. A row that no search would send stops the plan. The one order that is ours: set B's rules-only `exact` rows, which no search sends today, stand before the first opened row of their batch, or last where there is none (ruled before any call).

Set A goes in batches of one asked product (three trials) and one row at a time (one trial); B and the live batches three times. Batches of set A are 1 to 4 rows and nearly half hold one: an H5 ask has one wrong product only, and a right dev row may have no wrong row of its product. The recorded live batches that were not empty held 5, 6, 1 and 1. **Trial 1 is the figure**; later trials say how stable it is. A row without a verdict is not accepted, and is counted.

## Limits

- Shapes are given equal weight; how often each occurs in real searches is not known, and nothing here says it.
- Labellers and judge are all Claude models: an error they share is not seen.
- The judge is not told that the rules rejected a row, or why. That is how the product runs it.
- In a search the judge gets the listing's stored title while the rules read the page title of this run; here both are one title.
- Set B keeps the gold must-haves in the ask. A planner may write none: with must-haves and pack quantity dropped, 69 of 125 dev rows called `exact` are gold `exact`, and the search opens 6 dev rows, 2 of them gold `variant` (the second figure is from PR 97's second review). What `exact` means when nothing narrower was typed is for the owner.
- One dev product's must-have (`kobra-3-max-v2-combo-de`, 73 characters) is longer than a planner may write, and is sent whole.
- The read order of set B's batches is the snapshots' order. No batch is over 15, so the order cuts nothing.

## Commands

```sh
node evals/judge/build-rows.ts candidates --live <searches.jsonl> --live <searches.jsonl> --out <dir>
node evals/judge/label-sheet.ts <dir>/candidates.json <sheets-dir>       # two blind sheets
node evals/judge/build-rows.ts freeze --from <dir>/candidates.json --labels <l1.json> --labels <l2.json> --labels <l3.json>
node evals/judge/run.ts --run <id> --model claude-haiku-5-5 --dry-run                # the plan; contacts nothing
node --env-file=<.env> evals/judge/run.ts --run <id> --model claude-haiku-5-5 --limit 3   # the smoke
node --env-file=<.env> evals/judge/run.ts --run <id> --model claude-haiku-5-5        # the rest, same run id
node evals/judge/report.ts <id>
```

`freeze` writes `sets/j1/rows.json`, its sha256 and the label files, and refuses to do it twice; every run opens the rows by that hash. `--dry-run` gives the counts and writes nothing. The label files name the model each labeller ran on; `sets/j1/README.md` says what that is worth.

A run writes to `evals/out/judge/<id>/` (gitignored), needs a clean tree, and resumes. It stops before a batch whose worst case (USD 0.03, the harness's own cap) could pass the cap, which is at most USD 0.50 over all invocations of a run; an unknown cost is booked at its worst case. The model has to be typed and can be no other than `claude-haiku-5-5`. The report counts failed calls, truncated, repaired and partial replies and rows without a verdict by batch size, over all parts and trials. A run also stops when its first three batches cost over twice what spike D projects, and after three failed batches in a row. The key is read from the environment, never printed, and no line that holds it is written.
