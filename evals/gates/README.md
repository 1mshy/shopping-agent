# The Phase 2 gate drills

Runs that answer the design plan's Phase 2 exit criteria with a record. Each drill is a set of
checks; a check has a count n of what it looked at, and passes only with n above 0 and nothing
broken. A gate with a check that is not measured is not measured.

| Drill | Gate | Model | Contacts |
| --- | --- | --- | --- |
| `corpus` | 4, zero critical regressions on the frozen corpus | none | nothing |
| `outage` | 2, model outage drill | none (a scripted server) | nothing outside this machine |
| `refusal` | the adapter gate's refusal clause | none (a scripted server) | nothing outside this machine |
| `adapter` | the adapter gate's live clauses | **the real one** | the model provider; the public model price lists |
| `cancel` | 3, cancelling a run during a model step | **the real one** | the same |

```bash
node evals/gates/run.ts corpus
node evals/gates/run.ts outage               # about nine minutes
node evals/gates/run.ts outage --real-time   # about 80 minutes; the machine must stay awake
```

`--run <id>` names the run (an id is used once), and `--allow-dirty` lets a changed tree run; the
manifest then says `-dirty`. The exit code is 0 for a pass, 1 for a failure or a gate not measured,
and 2 when the drill did not run. The record goes to `evals/out/gates/<run id>/` (gitignored):
`manifest.json`, one JSON line per arm or report, and `report.txt`.

## `corpus`

The corpus runs in `pnpm test`; this adds the count by the plan's four words, against a committed
baseline (`baseline.json`) that holds a hash of every case and of every area's folder. A case that
was edited, removed, skipped or did not run is a regression, whatever the test runner says. A case
added since the baseline is named and not counted.

- **currency**: every case of `currency-resolution`, `converted-price-refusal`,
  `known-failure-converted-currency`, `shopify-market-prefix` and `regional-url`.
- **variant**: every case of `known-failure-wrong-variant`, and the cases of `match-identifiers`,
  `match-owner-rulings` and `match-title-rules` whose expected relation is `variant`.
- **stale**: every case of `stale-read`.
- **fabricated**: every case of `price-text-parsing`, `known-failure-financing-price` and
  `known-failure-coupon-missed`.

Two gaps are printed beside the count every time. No corpus case holds a figure invented by a model
(what keeps one out is tested in `apps/server/test/search/model-steps.test.ts`), and none covers
another variant's price read onto the right listing.

A change of a case is a ruling. After one, commit it, then take the baseline again and commit that:

```bash
node evals/gates/run.ts corpus --write-baseline --ruling "<what was ruled, by whom, when>"
```

## `outage`

Each arm is an install of its own in this process, through the server's composition root: the real
scheduler and jobs, sweep, outbox, health job, search service, breaker and model adapter, over a
scripted model server on 127.0.0.1, scripted shops and a scripted search engine. Two listings are
watched and read six times; then the server goes down as one watched price drops by 10%, eight
health slots pass, and it comes back for two more.

| Arm | The server | Searches |
| --- | --- | --- |
| `control` | stays up | 1 |
| `refused` | port closed; the health job finds it | 4, before slot 5 |
| `refused_after_searches` | port closed; the searches open the breakers first | 4, before slot 1 |
| `hang` | accepts and never answers | 2, before slot 5 |
| `error_503` | answers 503; **beside the gate** | 4 before slot 1, 4 before slot 5 |

What it shows: a search during the outage ends ranked, with prices, inside its deadline; both its
model steps are recorded as lost; the row only a model could decide reads "Unconfirmed: the rules
could not tell..."; the watch path's reads, alerts and deliveries equal the control arm's; each
endpoint has one "is down" notice over the slots and one "is back" after.

What it does not show:

- **The clock of the model adapter.** An adapter reads its deadline on the machine's clock, so the
  drill hands it that deadline less the offset. Nothing else is translated.
- **Real hours.** The clock is the machine's plus an offset that the drill moves, and the scheduler
  is told to read it again, as after a laptop's sleep. The record states it. `--real-time` waits
  instead (control and `refused`, five slots and one of recovery), after a jumped baseline.
- **One notice per outage.** "Fires once" is read per endpoint: with a planner and a judge on one
  server, one outage gives two notices. The record holds both numbers.
- **Who asked a closed port.** `jobs_ask_the_model_for_nothing_but_its_record` can only be read
  where a server hears the requests: the control, `hang` and `error_503` arms. A request a job makes
  while a search runs is recorded as the search's, so the check covers the time between searches.
- **Delivery to a device.** Only the in-app channel is configured.
- **A row already judged.** A model's verdict is cached, so a product searched before an outage can
  keep its judged label during it. Each arm searches for the first time after the server went down.

## The live drills: `adapter` and `cancel`

They cost money, and only the orchestrator runs them. No test and no CI job does.

```bash
node evals/gates/run.ts adapter --dry-run    # the plan: calls and projected cost; reads no key
node --env-file=<.env> evals/gates/run.ts adapter --run <id> --model claude-haiku-5-5
node --env-file=<.env> evals/gates/run.ts cancel --run <id> --model claude-haiku-5-5
```

The model is typed out and has no default. The key comes from `CLAUDE_API_KEY` and the address from
`CLAUDE_API_URL` (the official one when unset). A changed tree is refused, with no flag around it.
Give both drills the same run id: they then share one cap.

**Money.** The cap is USD 0.50 for a run id, over every invocation (`lib/ledger.ts`); no flag raises
it. A line is written to `spend.jsonl` before each request leaves, holding the most the request can
cost, and a second when its reply was read whole, holding what it did cost. A request that was cut
or failed stays booked at its most. A ledger that cannot be read stops the run.

**Going on.** The same command again runs only what has no record yet. A unit with a record is done,
whatever it shows. A run id is one commit and one model.

**What is contacted.** Shops and the search engine are scripted; no real one is asked. Each
invocation saves three endpoints, and the endpoint service's own probe sends about eight small model
requests for each and reads the public model price lists.

**What a folder holds**, `evals/out/gates/<run id>/`: `manifest.json` (commit, model, price card),
`spend.jsonl`, and for each drill `<drill>.jsonl` and `<drill>-report.txt`. A unit's line holds every
request body as sent, the usage the wire stated, and the steps the product recorded. No line that
holds the key is written.

### `adapter`

Six searches, three calls given 16 output tokens, and one conversation of six messages.

| Check | Shows |
| --- | --- |
| `searches_made_both_model_steps` | interpret and judge both answered in each search |
| `a_later_chat_turn_reads_the_cache` | cached tokens read on a later call of the conversation |
| `reasoning_tokens_are_recorded_where_a_call_thought` | the record's count is the wire's, and above zero |
| `recorded_cost_equals_the_hand_calculation` | every whole reply, at least 10, on a card written in the drill |
| `the_saved_prices_are_the_drills_card` | the endpoints were saved with that card |
| `truncation_is_typed_and_not_retried` | `truncated` by the output cap, nothing sent after it |
| `no_request_breaks_the_rules` | no sampling parameter, prefill or thinking budget in any body |

The cached prefix is the chat's tools and system text, repeated on every turn. The messages of the
conversation are not cached, and a search asks for no caching at all.

### `cancel`

Sixteen trials on the search (6 during interpret, 10 during the judge) and 2 on the chat, half before
the response headers and half as the reply's first bytes come. The cancel goes through the product's
route and is triggered by the request itself, not by a timer on the search. **A trial counts only if
the step's last attempt ended `aborted`**; any other is listed as missed and is not replaced. A
counted trial is placed where it landed. Records are read again three seconds after the run ended.

It does not show that the provider stopped generating or billing. A cancel during interpret comes
before any shop is read, so only the judge trials can show evidence returned.

### `refusal`

Each model step of a search is refused once **by a scripted server**. The stream has the documented
shape; no refusal has been recorded.

## What is never a gate result

- `rulesOnly: true` by itself. It says that no model decided a row, which is also true of a search
  whose rows the rules decided. The evidence of an outage is `coverage.modelSteps` and an undecided
  row.
- A cancel that landed between two model steps, when no request was on the wire.
- A cache read taken from the endpoint probe. A search makes no multi-turn call and asks for no
  caching, so a cache read is shown on the chat's repeated prefix or not at all.
- A scripted refusal reported as a live one.
- The 503 arm, either way.
- Any clause with n = 0.
