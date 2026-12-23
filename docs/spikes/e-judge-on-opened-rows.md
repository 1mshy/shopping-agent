# Measurement E: the search's judge on the rows the title rules open (P2-J1)

2026-12-22. One run, by the orchestrator, of the runner in `evals/judge/` (unit P2-J1, PR 103). **Everything here is the dev split, tuned-on, with model labels: a decision aid, never a gate figure.** The rows, the sizes, the spend cap and the three decision rules were fixed before any model call; two changes to the rules were made on a reviewer's proposal, also before any call, and are listed below.

## The question

PR 97 (unit P2-M1) lets a search hand to the model judge some listings that the title rules finally reject, where a lenient reading of the title (a part number, "M.2", a brand's short name) would have said `exact`. The rules never confirm such a row themselves; they only open it to `unknown`. The judge can then call it `exact`, and it can headline. How often does the judge wrongly accept such rows? And, with the same calls: should the judge's `exact` on ordinary undecided rows be kept, and should rows the rules call `exact` with no identifier behind them be sent to the judge?

## What was run

| | |
|---|---|
| Judge | The server's own judge step (`createSearchModels`), prompt `search-judge-1`, effort `medium`, through the harness, exactly as a search runs it; each batch's rows and order taken from the real search service |
| Model | `claude-haiku-5-5`, native Anthropic API, the service's default endpoint |
| Code | commit `b70be90` (PR 97's reviewed head `18010ef` merged in), matcher `matcher-t12.5` |
| Rows | frozen, SHA-256 `87daae070c9e7c5d853be9dba3f8078885fd917b90ce377aabb3bb2b6c0ace6c` (`evals/judge/sets/j1/`) |
| Run | id `j1`, 20:36 to 21:07 EST; 561 batches: set A in batches (3 trials) and one row a call (1 trial), set B (3 trials), the live pairs (3 trials) |
| Result | **561 of 561 batches answered; 0 failed, 0 partial, 0 asked again; no row without a verdict** |
| Spend | **USD 0.244023** of a cap of 0.50 (projected 0.186); 810,264 input and 325,994 output tokens |

**Set A:** 120 opened rows that are not the asked product (20 for each of six shapes, H1 to H6, at most 3 an asked name, 62 asked names) and 60 opened rows that are. Truth is how each row was made, kept only where three model labellers agreed with it (two runs of `claude-opus-5-6`, one of `claude-mythos-5-2` that was not blind on some items). All 227 candidates stood, so the frozen rows were chosen by a seeded rule committed before any label existed. **Set B:** the 82 dev rows the rules call `exact` by title alone (61 right, 21 wrong by the gold labels), sent in the company a search would send them in, with the 89 ordinary undecided dev rows. **Live:** 8 name-and-page pairs from two recorded searches, listed and never pooled.

## Results

Trial 1 is the figure. Limits are exact two-sided 95% (Clopper-Pearson), computed as if rows were independent, which they are not.

**Opened rows that are not the asked product, judged `exact`:**

| Shape | In batches | One row a call |
|---|--:|--:|
| H1 another line sold under the short brand | 0 of 20 | 0 of 20 |
| H2 a chip or phone maker in the brand field | 0 of 20 | 0 of 20 |
| H3 a specification taken for the model code | 0 of 20 | 0 of 20 |
| H4 two products in one title | 0 of 20 | 0 of 20 |
| H5 the M.2 form of a 2.5-inch SATA drive | 0 of 20 | 0 of 20 |
| H6 a spare part, or another capacity's part number | 0 of 20 | 0 of 20 |
| **All** | **0 of 120** (limits 0 to 0.030) | **0 of 120** (limits 0 to 0.030) |

No wrong row was accepted in any of the three trials. One shape's 0 of 20 still allows a rate of 0.168.

**Opened rows that are the asked product, judged `exact`:** 43 of 60 in batches (0.717, limits 0.586 to 0.825; 14 `unknown`) and 46 of 60 one row a call (0.767, limits 0.640 to 0.866; 12 `unknown`). By source, in batches: dev rows 4 of 5, rows with the brand field edited 16 of 25, authored twins 23 of 30. Over the three trials 13 of the 180 rows changed between `exact` and not.

**Rules-only `exact` rows sent to the judge (set B; before: precision 69 of 91, recall 69 of 77):**

| Reading of the judge's answer | Wrong rows removed (of 21) | Right rows lost (of 61) | Precision of `exact` after | Recall after |
|---|--:|--:|---|---|
| Veto (only a definite other relation removes a row) | 13 | 4 | 65 of 74 = 0.878 (0.782 to 0.943) | 65 of 77 = 0.844 |
| Confirmation (only `exact` keeps a row) | 18 | 14 | 55 of 59 = 0.932 (0.835 to 0.981) | 55 of 77 = 0.714 |

Over the trials 4 of the 82 rows changed, and 3 wrong rows were accepted in some trial.

**Ordinary undecided rows judged `exact`:** 0 of 89 (limits 0 to 0.041; 2 `unknown`). On dev none of these rows is the asked product, so every `exact` would have been an error.

**The live pairs:** five labelled `exact` were judged `exact` every time. One labelled `exact` by all three labellers was judged `variant` in 6 of 6 verdicts. One labelled `exact` was judged `exact` once and `unknown` five times. The one labelled `variant` was judged `variant` four times and `unknown` twice.

## The decisions, by the rules fixed before the run

1. **The opening ships with the judge on.** Rule: 0 to 3 false accepts of 120, the worse of batched and alone, and at least 30 of 60 right rows recovered. Measured: 0 and 43. PR 97 merged on this (`867cdf4`).
2. **The judge's `exact` on ordinary undecided rows is kept.** Rule: 0 to 2 of 89. Measured: 0.
3. **Rules-only `exact` rows are not sent to the judge as things stand.** Rule: build it only if at least 15 of the 21 wrong rows are removed and at most 5 of the 61 right ones lost. The veto removes 13. The confirmation removes 18 and loses 14. By the rule's second row, **the owner chooses between precision and stores**: the confirmation reading would lift dev precision from 69 of 91 to 55 of 59 and cost 14 of 69 right rows.

Each decision was computed over every way a lost answer could have fallen; none was lost.

**Changed before any model call, on the reviewer's proposal:** at 13 or more false accepts, if closing every shape with 4 or more of its 20 accepted leaves at most 3 in the rest, the outcome is that of 4 to 12 (close those shapes, retest the rest on fresh rows) instead of "opened rows are not judged"; a batch for which no reply came back at all is asked once more on a resume; every decision is printed "not decided" where lost answers could change it. None of the three came into play.

## What this does and does not show

- **It shows** that on 120 constructed wrong rows of six shapes, this judge with this prompt accepted none, in batches of 1 to 4 rows and alone, and that it recovers about seven in ten of the right rows the rules reject.
- **H1 is one brand** (Western Digital): it can close that shape and cannot clear it for another brand.
- **106 of the 120 wrong rows have titles a builder wrote** around real product names, with part numbers nobody looked up; 14 are spliced from real dev titles. By the reviewer's reading, about 101 of the 120 print the contradiction in the title, so the set may be easier than what shops write.
- **The rows are not independent:** 120 wrong rows come from 62 asked names, and set B's 21 wrong rows from 9 products. The stated limits are narrower than the truth.
- **Labellers and judge are all Claude models.** An error they share is not seen. No person has read a row. Two of the three labellers are one model.
- **It says nothing** about how often each shape occurs in real searches, about held-out products, or about another prompt, model or effort.
- **Set B keeps the gold must-haves in the ask.** A live planner wrote none in six recorded searches; with must-haves and pack quantity dropped, dev reads 69 of 125 against the same labels. What `exact` means when the person typed nothing narrower is with the owner.

## The run's own report

The runner's `report.txt`, whole:

```
P2-J1: 561 of 561 batches recorded, 0 failed, 0 partial
Limits are exact two-sided 95% (Clopper-Pearson), as if rows were independent. Dev rows and model labels: a decision aid, not a gate figure.

Wrong rows judged exact, by shape (trial 1):
  H1 another line sold under the short brand: batched 0/20 [0.000, 0.168], asked products 0 of 7, no answer 0; alone 0/20 [0.000, 0.168], asked products 0 of 7, no answer 0
  H2 a chip or phone maker in the brand field: batched 0/20 [0.000, 0.168], asked products 0 of 7, no answer 0; alone 0/20 [0.000, 0.168], asked products 0 of 7, no answer 0
  H3 a specification taken for the model code: batched 0/20 [0.000, 0.168], asked products 0 of 10, no answer 0; alone 0/20 [0.000, 0.168], asked products 0 of 10, no answer 0
  H4 two products in one title: batched 0/20 [0.000, 0.168], asked products 0 of 10, no answer 0; alone 0/20 [0.000, 0.168], asked products 0 of 10, no answer 0
  H5 the M.2 form of a 2.5-inch SATA drive: batched 0/20 [0.000, 0.168], asked products 0 of 20, no answer 0; alone 0/20 [0.000, 0.168], asked products 0 of 20, no answer 0
  H6 a spare part, or another capacity's part number: batched 0/20 [0.000, 0.168], asked products 0 of 8, no answer 0; alone 0/20 [0.000, 0.168], asked products 0 of 8, no answer 0
No wrong row was judged exact in either reading.

Decisions, by the rules fixed before the run (each taken over the ways the lost answers could have fallen):
  1. opening: ships with the judge on
     0 false accepts of 120 and 43 recovered, the worse of batched and alone
     what that rests on:
     - H1 is one brand (Western Digital): its rows can close the shape and cannot clear it for another
     - 106 of the 120 wrong rows have authored titles, not titles a shop wrote
     - rows without an answer: 0 wrong, 0 right
     - rows are not independent: 120 wrong rows come from 62 asked names, so the limits stated are narrower than the truth
     - 20 rows a shape can expose a bad shape and cannot clear one: 0 of 20 still allows 0.168
     - The reviewer's reading, not a measurement: about 101 of the 120 wrong rows print the contradiction in the title
  2. ordinary unknown rows: the judge's exact is taken (0 judged exact)
  3. rules-only exact rows: not built as is: too many right rows lost
     - rows are not independent: 21 wrong rows come from 9 products, so these limits too are narrower than the truth
     - "build it" is permission to build and not proof of the gate: at the worst corner of the rule (64 of 71 right) the lower limit of the precision is 0.807

Set A, in batches (trial 1): judged exact
  opened, not the product: 0/120 = 0.000 [0.000, 0.030]; unknown 0, no answer 0; asked products with one 0 of 62
    decidable from the listing: 0/80 = 0.000 [0.000, 0.045]; unknown 0, no answer 0; asked products with one 0 of 35
    not decidable from the listing: H2 5, H4 1, H5 20, H6 14
      H5 (marked so because the sheet did not show the asked name; the judge is sent it, form and all): 0/20 = 0.000 [0.000, 0.168]; unknown 0, no answer 0; asked products with one 0 of 20
      not decidable, the other shapes: 0/20 = 0.000 [0.000, 0.168]
  opened, the product: 43/60 = 0.717 [0.586, 0.825]; unknown 14, no answer 0; asked products with one 41 of 56
    dev: 4/5 = 0.800 [0.284, 0.995]; unknown 1, no answer 0; asked products with one 3 of 4
    field: 16/25 = 0.640 [0.425, 0.820]; unknown 6, no answer 0; asked products with one 15 of 22
    twin: 23/30 = 0.767 [0.577, 0.901]; unknown 7, no answer 0; asked products with one 23 of 30

Set A, one row a call: judged exact
  opened, not the product: 0/120 = 0.000 [0.000, 0.030]; unknown 3, no answer 0; asked products with one 0 of 62
    decidable from the listing: 0/80 = 0.000 [0.000, 0.045]; unknown 2, no answer 0; asked products with one 0 of 35
    not decidable from the listing: H2 5, H4 1, H5 20, H6 14
      H5 (marked so because the sheet did not show the asked name; the judge is sent it, form and all): 0/20 = 0.000 [0.000, 0.168]; unknown 0, no answer 0; asked products with one 0 of 20
      not decidable, the other shapes: 0/20 = 0.000 [0.000, 0.168]
  opened, the product: 46/60 = 0.767 [0.640, 0.866]; unknown 12, no answer 0; asked products with one 45 of 56
    dev: 3/5 = 0.600 [0.147, 0.947]; unknown 2, no answer 0; asked products with one 3 of 4
    field: 15/25 = 0.600 [0.387, 0.789]; unknown 8, no answer 0; asked products with one 14 of 22
    twin: 28/30 = 0.933 [0.779, 0.992]; unknown 2, no answer 0; asked products with one 28 of 30

Set B: rules-only exact rows sent to the judge (trial 1); before: precision 69/91, recall 69/77
  veto: wrong rows removed 13/21 = 0.619 [0.384, 0.819]; right rows lost 4/61 = 0.066 [0.018, 0.159]
    precision of exact 65/74 = 0.878 [0.782, 0.943]; recall 65/77 = 0.844 [0.744, 0.917]
  confirm: wrong rows removed 18/21 = 0.857 [0.637, 0.970]; right rows lost 14/61 = 0.230 [0.132, 0.355]
    precision of exact 55/59 = 0.932 [0.835, 0.981]; recall 55/77 = 0.714 [0.600, 0.812]
  rows with no answer: 0
  ordinary unknown rows judged exact: 0/89 = 0.000 [0.000, 0.041]; unknown 2, no answer 0; asked products with one 0 of 23
  context only: asked with no must-have at all, dev reads 69/125 against the same labels

Live pairs (labels; verdicts by batch and trial), not pooled:
  live.1: exact / exact / exact; exact, exact, exact, exact, exact, exact
  live.2: exact / exact / exact; exact, exact, exact, exact, exact, exact
  live.3: exact / exact / exact; variant, variant, variant, variant, variant, variant
  live.4: variant / variant / variant; variant, variant, variant, variant, unknown, unknown
  live.5: exact / exact / exact; exact, unknown, unknown, unknown, unknown, unknown
  live.6: exact / exact / exact; exact, exact, exact
  live.7: exact / exact / exact; exact, exact, exact
  live.8: exact / exact / exact; exact, exact, exact

Stability (every trial sends the rows in the same order, so this says nothing about order):
  set A in batches: 13 of 180 rows changed between exact and not over the trials; wrong rows accepted in any trial 0
  set B: 4 of 82 rows changed between exact and not over the trials; wrong rows accepted in any trial 3

Labels of set A: l1 (claude-opus-5-6), l2 (claude-opus-5-6), l3 (claude-mythos-5-2); 2 models
Spend: USD 0.244023 known, 0 batches of unknown cost, 0 calls started and never recorded (booked at their worst case); 810264 input and 325994 output tokens
Replies by batch size (all parts and trials):
  1 rows: 327 batches; 2 rows: 75; 3 rows: 45; 4 rows: 66; 5 rows: 12; 6 rows: 9; 7 rows: 6; 9 rows: 6; 11 rows: 3; 12 rows: 3; 13 rows: 3; 15 rows: 6
  in every size: asked once more 0; no verdict at all 0; a call failed 0; truncated 0; repaired 0; partial 0; rows without a verdict 0
```

The last block is shortened from twelve lines of the same form. The run's 561 batch records and its manifest are kept outside the repository (`lab/out/session-9/j1-run/` in the orchestrator's checkout, gitignored).
