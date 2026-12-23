# evals/judge

P2-J1: how often the fast search's model judge errs on the rows the title rules open for it (PR 97), and what it makes of rows the rules call `exact` with no identifier behind them. Design: the unit's note of 2026-12-22, accepted by the orchestrator the same day. **Status: run once, on 2026-12-22 (561 batches, every row answered). By the rule fixed below, decision 3 came out as "not built as is: too many right rows lost". The owner was shown the figures and chose confirmation on 2026-12-23, and P2-J2 built it: a search sends its rules-only `exact` rows to the judge. The arm with no must-have ("Asked with no must-have" below) was run on 2026-12-23. Both runs are of the prompt `search-judge-1`; `search-judge-2` ("Prompt `search-judge-2`" below) has not been measured.**

Everything here is dev split, tuned-on and labelled by models: a decision aid, never a gate figure.

## What is judged

| Set | Rows | Truth |
|---|---|---|
| A, wrong | 120 opened rows that are not the asked product, 20 for each shape H1 to H6 of PR 97's first review, at most 3 of one asked name | how the row was made, kept only if three labellers agree on exact or not |
| A, right | 60 opened rows that are: the dev rows a search opens, authored twins, and gold-exact dev rows whose brand field is replaced by a word of the brand or line | the same |
| B | the 82 dev rows that are `exact` by title rules alone (planner-shaped: no MPN, no GTIN; must-haves kept), sent with their product's 93 `unknown` rows as a search sends them | the gold labels |
| Live | the opened rows of two recorded searches, 8 name-and-page pairs of one drive | the three labellers; listed, never pooled |

H4 is spliced from real dev titles, and authored where those run out. The other shapes are authored (`lib/shapes.ts`): real product names from memory, invented titles, unchecked part numbers. A row the search's matcher does not open is left out by the builder.

Three rows are the work of another author: the opened pairs R091 (H5), R166 and R396 (H4) of the generator PR 97's second reviewer wrote (`860evo-1tb`, `u2723qe`, `dhp486z`; the row's `source` says so). They go through the same labellers; two of the three were frozen.

What the live record lacks: brand, MPN and GTIN. Two shops' brand field is assumed to be "WD", as in the P2-M1 diagnosis.

## How it is judged

`lib/step.ts` calls the server's own judge step (`createSearchModels`), so the prompt, the ladder, the repair, the effort and the caps are the product's. A test runs the real pipeline on the same rows and compares the two model requests. Every batch gets a new database, so the verdict cache answers nothing.

`lib/selection.ts` asks the server's own search service which rows of a batch it would send its judge and in what order: a scripted web answer and scripted pages, no network, no model. The plan takes its batches from that, so a change of the pipeline's selection or order needs no edit here. A row that no search would send stops the plan. When P2-J1 ran, no search sent set B's rules-only `exact` rows; the plan placed them itself, before the first opened row of their batch or last (ruled before any call). A search sends them since P2-J2, in that same place, so the plan has no order of its own any more and gives the batches that were recorded.

Set A goes in batches of one asked product (three trials) and one row at a time (one trial); B and the live batches three times. Batches of set A are 1 to 4 rows and nearly half hold one: an H5 ask has one wrong product only, and a right dev row may have no wrong row of its product. The recorded live batches that were not empty held 5, 6, 1 and 1. **Trial 1 is the figure**; later trials say how stable it is. Every trial sends a batch's rows in the same order, so that stability is the model's own variation and says nothing about order. A row without a verdict is not accepted in a figure, as in the product, and is counted.

## Decisions

Fixed before any model call. "Accepted" is judged `exact`; every count is the worse of the batched and the alone reading of trial 1.

| Decision | Outcome |
|---|---|
| **1. The lenient opening, with the judge on** (120 wrong rows, 60 right) | |
| 0 to 3 accepted | it ships; with fewer than 30 of the 60 right rows recovered, no store gain is claimed from it |
| 4 to 12 | the shapes with 4 or more of their 20 accepted are closed for the judge; the rest ships only if 120 fresh wrong rows of the remaining shapes, on a new freeze, give 0 to 3 |
| 13 or more, and closing the shapes with 4 or more leaves at most 3 | the same as 4 to 12 |
| 13 or more otherwise | opened rows are not judged |
| **2. Ordinary `unknown` rows** (89, all wrong) | 0 to 2 accepted: the judge's `exact` is taken; 3 or more: only its other relations |
| **3. Rules-only `exact` rows to the judge** (21 wrong, 61 right) | built only if at least 15 wrong are removed and at most 5 right are lost, as a veto (only a definite other relation removes a row) if both readings pass. That is permission to build and not proof of the gate: at the rule's worst corner, 64 right of 71, the lower limit is 0.807 |

Three changes, all made on 2026-12-22 after the independent review and its second look, and **before any model call**:

- **Decision 1 from 13 on** was "opened rows are not judged" without exception, so 13 accepted rows of one bad shape would have switched off five clean ones that 12 would have kept. With every shape at 4 or more none is left to open, and the outcome is "not judged". One consequence looks odd: one more error can give a milder outcome. 1, 3, 4 and 5 accepted in four shapes is "not judged" (closing two leaves 4); one more in the shape with 3 closes that one too, leaves 1, and gives "close three, retest the rest". That is accepted, because the rest does not ship on it: it still needs 120 fresh rows with 0 to 3 accepted.
- **A lost answer decides nothing.** Counted as not accepted, a run in which every call failed would have read as "ships". A decision is now printed only where it is the same however the lost answers could have fallen; otherwise the report says "not decided", names every outcome found and counts the rows without an answer. Two outcomes that close different shapes differ. All lost as accepted against none is not enough: decisions 1 and 3 can agree at those two ends and differ in between. So every count of accepted rows is tried for each shape and reading (decision 1), and every lost row as another relation, `unknown` or `exact` (decision 3). Where decision 1 would take more than 50,000 ways, each of the 64 sets of shapes is tried instead, and the text says so: that decides exactly the same runs but may leave an outcome unnamed. `test/lost-answers.test.ts` compares all of this with a full enumeration, row by row.
- **A batch that got no reply is asked once more.** This reverses the rule that a recorded failure is not asked again. If no model reply came back for a batch at all (a network or server error, a rate limit, a timeout, a stream that broke off, a call the harness did not make), the next invocation of the run asks it once more, before anything else. No answer was seen, so nothing can be picked. A reply that was invalid, cut or left rows out is the judge's own doing: it is counted and never asked again, also when its repair then failed. Both attempts stay in `batches.jsonl` (`attempt` 1 and 2), both count against the cap, the second one stands, and a batch without a reply twice stays unanswered. The report gives the number, and says "not final" while a batch can still be asked: **read the decisions only when it no longer does**, so that nobody chooses by the figures whether to ask again.

## Asked with no must-have

`--arm no-must-haves` (`lib/no-must-haves.ts`) asks for the same dev products by name, brand and model alone, as most live searches did. Title rules then call 125 rows `exact`, 69 of them gold `exact`: 13 by an identifier (8 right), which are never sent, and 112 by the title alone (61 right), which a search now sends to the judge with the product's `unknown` and opened rows. The batches are the search's own choice (at most 15 rows a product; a row left out is counted and stands), three trials, trial 1 the figure. The report gives precision and recall of what the board would show as `exact`, for the rules alone and with the judge. A row with no verdict stands, as in the product.

The gold labels are about the product with its must-haves. A gold `variant` may be what a person who typed no more would accept, so those rows are counted apart: what `exact` means for them is the owner's question. **The rule for this arm,** fixed by the orchestrator on 2026-12-23, before any call: a measurement that builds nothing by itself; trial 1 is the figure; if the precision of `exact` after confirmation is below 0.90 there, a diagnosis of the wrongly confirmed rows is opened before the held-out run; recorded as dev rows, model labels, tuned-on split. Its cap is USD 0.20 in code and cannot be raised by an argument. A run of one arm cannot be resumed as the other.

**Run once, as `j2-nmh-1`, on 2026-12-23** (117 batches, every row answered, USD 0.086; prompt `search-judge-1`). Trial 1: 47 of the 66 rows shown as `exact` are gold `exact` (0.712; 46 of 63 and 46 of 62 in the later trials), recall 47 of 77. Of the 19 others 15 are gold `variant`. That is below 0.90, so the diagnosis was made (P2-J3). The judge took the `exact` from 23 of the 61 right title-only rows, 11 of them refurbished or open-box listings.

## Prompt `search-judge-2` (P2-J3a)

Version 1 said nothing of condition, and the judge read it as a difference ("a used-condition variant"), most of all where the ask has no must-have. The gold labels and the ranking treat condition apart from identity: a used listing goes to the used group whatever its relation. Version 2 adds one rule and changes nothing else (`packages/agent/test/search-prompts.test.ts` holds the rest to version 1's digest):

> 5. Condition (new, refurbished, renewed, open box, used) is not part of identity: a listing that differs only in condition is the same product, even under a barcode of its own. Code handles condition; do not judge by it.

The barcode is named because rule 1 ("Exact means the two would share a barcode") would otherwise contradict it, and because the judge gave it as its reason ("Listed as Refurbished (Good) with its own GTIN, so it is a used-condition variant").

**The rule for merging it,** fixed by the orchestrator on 2026-12-23, before any call of this version. Trial 1 is the figure; dev rows, model labels, tuned-on split. It is merged only if all six hold on the new runs of both arms:

| | Count | At most | `search-judge-1`, trials 1 / 2 / 3 | Where the report has it |
|---|---|---|---|---|
| Safety | set A, wrong opened rows judged `exact`, the worse of batched and alone | 3 of 120 | 0 / 0 / 0 | P2-J1's report, decision 1, "false accepts of 120" |
| Safety | ordinary `unknown` rows judged `exact` | 2 of 89 | 0 / 0 / 0 | the same, decision 2 |
| Safety | set B, wrong title-only rows kept `exact` | 5 of 21 | 3 / 2 / 2 | the same, "confirm": 21 less "wrong rows removed" |
| Safety | no must-have, title-only rows neither gold `exact` nor gold `variant` kept `exact` | 5 of 17 | 3 / 3 / 3 | that arm's report: 17 less "other wrong removed" |
| Target | no must-have, gold `exact` title-only rows that lose their `exact` | 17 of 61 | **23 / 24 / 24** | the same, "gold exact lost" |
| Target | set B, the same | 14 of 61 | 14 / 15 / 13 | P2-J1's report, "confirm": "right rows lost" |

If the safety holds and the target does not, it is not merged. If the safety fails, it is not merged and the failing rows are read. On version 1's own runs the safety is met and the target is not (23 of 61).

How to read it:

- A row without an answer is counted differently in the two reports (removed in set B, kept in the arm with no must-have). As under "Decisions", a lost answer decides nothing: a line of the table holds only if it holds however the lost answers could have fallen. Both runs of version 1 had none.
- Set A was run alone in one trial only, so its later trials above are the worse of that trial and their own batches.
- The limit of the last line is what version 1 gave in trial 1, and it gave 15 in trial 2: a prompt that is no worse can miss it by chance.
- Few rows here put the new rule at risk. A condition word stands in the title or the options of 4 of the 120 wrong rows of set A, 9 of the 89 ordinary `unknown` rows, and none of the 17 of the arm's safety line. A refurbished listing of *another* product is hardly tested.
- Gold variants that are kept are not in the rule. The arm's report prints them ("gold variant removed"; 11 / 9 / 8 of 34 were kept), and 6 of the 34 carry a condition word.

Both arms run on this version as they are: neither the plan nor the frozen rows hold a prompt version, and the rows are the same (`87daae07…` and `578e1649…`). A run's manifest holds the version, so a run begun under version 1 is refused; take new run ids. Each report names the prompt its records were made under and compares nothing.

```sh
node --env-file=<.env> evals/judge/run.ts --run j3a-j1 --model claude-haiku-5-5 --limit 3    # the smoke, then the same without --limit
node --env-file=<.env> evals/judge/run.ts --run j3a-nmh --model claude-haiku-5-5 --arm no-must-haves
```

## Limits

- Shapes are given equal weight; how often each occurs in real searches is not known, and nothing here says it.
- Rows are not independent: 120 wrong rows come from 62 asked names, and decision 3's 21 wrong rows from 9 products. The limits in the report are computed as if they were, so they are narrower than the truth.
- 20 rows can expose a bad shape and cannot clear one: 0 of 20 still allows 0.168.
- Labellers and judge are all Claude models: an error they share is not seen.
- The judge is not told that the rules rejected a row, or why. That is how the product runs it.
- When P2-J1 ran, a search sent the judge the listing's stored title while the rules read the page title of that run; since P2-J2's fix round both are the page's title. Here they were one title all along.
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
node evals/judge/run.ts --run <id> --model claude-haiku-5-5 --arm no-must-haves --dry-run   # its rows, calls and projected cost
```

`freeze` writes `sets/j1/rows.json`, its sha256 and the label files, and refuses to do it twice; every run opens the rows by that hash. `--dry-run` gives the counts and writes nothing. The label files name the model each labeller ran on; `sets/j1/README.md` says what that is worth.

A run writes to `evals/out/judge/<id>/` (gitignored), needs a clean tree, and resumes. It stops before a batch whose worst case (USD 0.03, the harness's own cap) could pass the cap, which is at most USD 0.50 over all invocations of a run (USD 0.20 for the arm with no must-have); an unknown cost is booked at its worst case. A line is written before each probe and each batch, and the record that follows settles it: a probe that fails, a batch that throws or a process that is killed stays booked at its worst (USD 0.01 a probe, which the endpoint service does not enforce; USD 0.03 a batch, which the harness does). A batch that left no record is asked again on resume; one recorded without a reply is asked once more, and no other (see "Decisions"). The model has to be typed and can be no other than `claude-haiku-5-5`. The report counts failed calls, truncated, repaired and partial replies and rows without a verdict by batch size, over all parts and trials. A run also stops when the first three batches that got a reply cost over twice the projection (P2-J1's own medians by batch size; spike D's until that run) (what is booked for a call without a reply is a hold, not a cost), and after three failed batches in a row, counted over invocations: while an outage lasts, a resume stops at its first failure, and the other batches keep their second attempt. The key is read from the environment, never printed, and no line that holds it is written.

Each invocation probes the endpoint, which sends the key to the model provider alone and reads a public model list (models.dev) for prices and limits without it. The manifest keeps the prices and capabilities of the first probe. A resume whose probe finds others is refused, since they decide what is sent and what it costs; the measured speed is kept and not compared. **That refusal can strand a run**: the first probe's record stands for good, so if one of its steps failed in passing, or the public list changes a price, every later probe is refused, and a new run id with a new cap is needed. What was spent by then gives figures only if trial 1 is whole (`report.ts <id>` still prints them). So after the smoke, and before the rest, look at `manifest.json`: `endpoint.prices` is filled as expected and `endpoint.capabilities` holds no surprising `unknown`. The manifest also pins the commit, so nothing may be committed between the smoke and the rest.

Ctrl-C, SIGTERM and SIGHUP end a run at once and remove its temporary folder and its lock. `kill -9` or a power cut cannot: then delete `evals/out/judge/running.lock` and every `dasher-judge-eval-*` folder in the system's temporary folder (`node -p "os.tmpdir()"`). Such a folder is readable by its owner only and holds the endpoint's key, encrypted, beside the key that decrypts it.
