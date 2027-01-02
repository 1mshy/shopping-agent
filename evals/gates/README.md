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
`manifest.json`, one JSON line per arm or report, and `report.txt`. Every report names its commit,
with `-dirty` when the tree had changes.

Everything runs in one process, through the server's composition root. No drill starts the built
server or the container, or shows `index.ts`'s own wiring.

## `corpus`

The corpus runs in `pnpm test`; this adds the count by the plan's four words, against a committed
baseline (`baseline.json`) that holds a hash of every case and of every area's folder. A case that
was edited, removed, skipped or did not run is a regression, whatever the test runner says. A case
added since the baseline is not counted, and one that does not pass fails the drill. So does an area
marked pending, whatever the baseline holds: none of its cases counts as passed.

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
| `error_503` | answers its model record as ever, and every model call with 503 | 4 before slot 1, 4 before slot 5 |

What it shows: a search during the outage ends ranked, with prices, inside its deadline; both its
model steps are recorded as lost; the row only a model could decide reads "Unconfirmed: the rules
could not tell...", held to a sentence written in the drill; the watch path's reads, alerts and
deliveries equal the control arm's, and none is more than a minute later (a tick of the sweep); the
outage has one notice that names both endpoints as down, at the first slot that can see it, and one
that names both as back, at the first slot after it. The first slot that can see it is the second
where the health job finds the outage by itself (one run that cannot reach an endpoint is not
evidence yet), and the first where searches opened the breakers before it.

The server's jobs ask the model for its free record, and for one small call an endpoint and slot once
that endpoint is held to be down (the health probe, S§5.7). Here that call is what says "is back",
since nobody searches between the recovery and the notice: `every_back_notice_follows_a_probe` fails
on a "back" at a slot with no probe of that endpoint recorded, or with one that the server did not
hear. In `error_503` the free record tells nothing apart: it is answered in the outage as after it.

`jobs_ask_the_model_only_for_its_record_and_a_probe_after_a_down` fails on any such call in the control
arm or during `hang`, on one before the "down" or after the "back", on a second for an endpoint at one
slot, on one that no run row holds, and on one to an endpoint whose breaker is open. It reads each
call as the server heard it: the stored key and model, no tools, thinking off, at most 16 output
tokens. In `error_503` a probe is sent and fails at every slot after the "down" but slot 5, where the
second searches have just opened the breakers, and the arm shows that none of them brings a "back"
before the server answers again.

The same check fails when a breaker counted a failure, or its open window ends later than it did, while
nobody searched: a probe that fails is not to be counted, nor to hold back a person's calls. The
breakers are read two minutes after every slot, as the searches before a slot begin, and after each
search. So that a slot's health run cannot fall among the searches, they begin three minutes before
it; a run in which they still reach it stops with an error and gives no verdict.

`breakers_are_cleared_only_by_a_call_that_works` holds each outage arm, and the control beside it, to
what may set a breaker's count back to 0. In the product (`apps/server/src/llm`) that is:

- a person's model call that got a reply;
- the health probe that got a reply, unless a person's calls opened the breaker while it was out. The
  job sends one only to an endpoint held to be down;
- a saved change of the endpoint's wire, base URL, model or key. The same key entered again resets it
  too, and so does taking the key away.

Each of these ends the open window as well. One thing more makes a window end earlier, and leaves the
count: a clock that was set back. A window that then ends more than 300 s ahead is cut to 300 s.

A window that has passed leaves the count as it is: the next call is let through as a trial, and if it
fails the count goes on from there and the window opens again. A probe that failed, a free record that
was answered, a health run, "Probe again" in the settings and the server's return by itself clear
nothing.

Nobody edits an endpoint in the drill. So while the server is down no count may fall, no window be
cleared or end earlier, and no call be recorded as worked, over a search or between searches; and a
search may not count more failures against an endpoint than it made calls to it. With the server up the
same holds between searches, but at a slot with a probe of that endpoint; after such a probe, and after
every search, the count must be 0, whatever it was before. n is the arm's looks at a breaker that had
counted a failure, and the report gives them for each endpoint; an arm with none is not measured. The
other looks, and the control's, can fail the check and are not in n.

While it answers, the scripted server refuses a key that is not the stored one (401) and a model it
does not have (404).

The gate needs its four outage arms: with one missing it is not measured
(`every_outage_arm_ran`). `--real-time` runs one of them, so its report is titled "Beside gate 2 ...
one arm of four", its check is `one_outage_arm_ran_in_real_time`, and it is never the gate's.

What it does not show:

- **The clock of the model adapter.** An adapter reads its deadline on the machine's clock, so the
  drill hands it that deadline less the offset. Nothing else is translated.
- **Real hours.** The clock is the machine's plus an offset that the drill moves, and the scheduler
  is told to read it again, as after a laptop's sleep. The record states it. A minute the drill jumps
  over is one no job ran in, so every arm steps through the minute after each read, where the outbox
  sends an alert, whether or not it searches there. `--real-time` waits
  instead (control and `refused`, five slots and one of recovery), after a jumped baseline.
- **A failure other than a 503.** No other failed answer is played: a "back" after a 401, a 404, a 429
  or a probe that timed out would not be seen here (`apps/server/test/llm` has such cases).
- **A person's call that clears a breaker.** After the recovery the probe always clears both before
  anyone searches. A product in which only a probe clears them passes.
- **What moved a breaker.** Two looks at its row are compared, and the finding says whether somebody
  searched between them, not which code did it. Not seen: a window that was moved and put back between
  two looks; a failure counted and cleared again between them, unless it left its time in the row; a
  count set back and raised to where it stood, unless that did; at the first slot after the recovery, a
  count that something else cleared before the probe did.
- **The judge's breaker in `hang`.** In a sound product it never counts there, and the report says "none"
  for it. The planner's call takes its whole 20 s; the judge's is cut by the search's 40 s deadline after
  6 to 9 s, and a timeout is evidence only after 20 s (S§5.7).
- **Broken products that pass**, each tried or plain from the plan:
  - a probe that clears a breaker which a person's calls opened while it was out: nobody searches during
    a probe here;
  - a count forgotten two hours after its last failure: no arm waits that long (one hour is seen);
  - a working call that clears every endpoint's breaker, or a probe whose success is put on the other
    endpoint: both endpoints come back, and are probed, at one slot;
  - a person's failed call counted on both endpoints, in `hang`: the search did call both. In
    `refused` it is seen;
  - a person's failed call counted on the other endpoint instead of its own, in `hang`; in `refused` it
    is seen;
  - a count lost at a restart: no arm restarts the server.
- **A person's failure that is not counted.** Over a search while the server is down the drill does not
  ask that a count rises. One that does not is seen only where the "down" comes at its slot because
  searches opened the breakers: in `refused_after_searches` and `error_503`, before slot 1.
- **A machine whose clock is set back during the run.** The product then cuts an open window, as above,
  and the drill reports it as a finding.
- **A search whose run is not linked.** How many calls a search made is read through
  `search_run.run_id`, which the product writes as best it can. Without it they read as none, and a
  failure that was rightly counted is reported as a finding.
- **An outage of a part.** Both endpoints go down and come back at the same slot. One that fails later
  than the other, or stays down longer, is told after an hour (S§5.7); the drill has no such arm
  (`apps/server/test/llm/health-outage.test.ts` has the cases).
- **Whose probe was heard.** Both endpoints have one server, key and model, so the server's side gives
  how many calls came at a slot, and the run rows give whose they were.
- **Who asked a closed port.** It hears nothing. A probe sent to one would still be in the run rows,
  which the check reads too; a request of any other kind would not be seen. A request a job makes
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
it. **A new run id brings a fresh USD 0.50, and nothing sums over run ids**: whoever starts another
one adds up what the earlier ones booked, and says that there were earlier ones. A line is written to
`spend.jsonl` before each request leaves, holding the most the request can
cost, and a second when its reply was read whole, holding what it did cost. A request that was cut
or failed stays booked at its most. A ledger that cannot be read stops the run.

**Going on.** The same command again runs only what has no record yet. A unit with a record is done,
whatever it shows. A run id is one commit, one model and one address.

**What is contacted.** Shops and the search engine are scripted; no real one is asked. Each
invocation saves three endpoints, and the endpoint service's own probe sends about eight small model
requests for each and reads the public model price lists.

**Which server answered.** The manifest, every record and the report's first line name the address
asked: host and path, never credentials or a query. A path other than the Messages API's own (`/v1`,
`/v1/messages`) may hold a token, so it is written as "(path withheld)"; two such paths on one host
are then not told apart, also not when a run id is continued. When the address, or any a request went
to, is this machine's own or on a private network, in any spelling, the report begins "NOT LIVE". A
public name is not looked up: one that this machine resolves to itself reads as public. The report
also gives the model as the replies name it.

**What a folder holds**, `evals/out/gates/<run id>/`: `manifest.json` (commit, model, price card),
`spend.jsonl`, and for each drill `<drill>.jsonl` and `<drill>-report.txt`. A unit's line holds every
request body as sent, the usage the wire stated, when a request was cut (`cutAt`, the time of day),
when it ended by a clock that is never set back (`endedUs`), which side cut it (`cutBy`), and the steps
the product recorded. No line that holds the key is written.

#### What they cost

The figures the dry run prints (`EXPECTED` in `lib/live-run.ts`), and where each comes from:

| Unit | Calls | USD | Basis |
| --- | --: | --: | --- |
| an endpoint's probe | 8 | 0.0010 | measured, 2026-12-15: about 0.0009 a run |
| a search | 2 | 0.0007 | measured, 2026-12-16: the dearest search, its summary step included |
| a truncation | 1 | 0.0002 | arithmetic: about 1,850 input tokens and 16 output |
| the conversation | 16 | 0.0120 | **an assumption**: no live chat had been recorded |
| a cancel in interpret | 1 | 0.0016 | arithmetic: what the ledger books for a request that is cut |
| a cancel in the judge | 2 | 0.0029 | the same, and one interpret call read whole |
| a cancel in the chat | 1 | 0.0020 | the same as for interpret |

What is booked for a cut request is the most it can have cost (every byte a token, every output token
used), so the cancel drill is billed less than it books.

### `adapter`

Six searches, three calls given 16 output tokens, and one conversation of six messages.

| Check | Shows |
| --- | --- |
| `searches_made_both_model_steps` | interpret and judge both answered in each search |
| `later_chat_turns_read_the_cache` | cached tokens read on more than half of the conversation's later calls |
| `reasoning_tokens_are_recorded_where_a_call_thought` | the record's count is the wire's, and above zero |
| `recorded_cost_equals_the_hand_calculation` | every whole reply, at least 10, on a card written in the drill |
| `the_saved_prices_are_the_drills_card` | the endpoints were saved with that card |
| `truncation_is_typed_and_not_retried` | `truncated` by the output cap, nothing sent after it (see below) |
| `no_request_breaks_the_rules` | no sampling parameter, prefill or thinking budget in any body, by the drill's own list and the product's |

The cached prefix is the chat's tools and system text, repeated on every turn. The messages of the
conversation are not cached, and a search asks for no caching at all. The plan's words are "above zero
on a repeated prefix". Every later call repeats it, and more than half must read some: a single hit
would also pass an adapter whose prefix changes from turn to turn, and the provider promises no hit,
so one miss does not fail the drill. The report prints how many of how many did.

**What the model wrote.** The product stores a chat reply only when it passes its check, and a fixed
sentence otherwise. Each message of the conversation therefore has a `written` in its unit's line: the
text of the run's last model call as the model wrote it, how that call ended (`ended`), whether the
stored message holds the text or a sentence in its place, that sentence's `ending`, and the rule named
in the run's detail (`leftOut`). The report gives one line a message, without the text; the call's end
is in it, so a refusal or a reply that was cut short is told from an answer that a rule left out. It is
a record and nothing more: no check reads it, and no verdict changes by it. It says `unreadable`, and
holds no text, where the last call may be missing: a payload that was trimmed, steps the run lost, a
run still written as running, or a last call that the stored ending cannot have come after. The two
chat trials of `cancel` have the same, unless their last call had no reply.

The truncation clause runs the ladder, the harness, the adapter and the recorder with the interpret
step's own prompt. It runs no step of a search and no chat, so a step that asked again after a
truncation would not be seen here (`refusal` does go through a search). The six searches are for one
product on scripted shops; they are not the search eval's runs.

### `cancel`

Sixteen trials on the search (6 during interpret, 10 during the judge) and 2 on the chat, half before
the response headers and half as the reply's first bytes come. The cancel goes through the product's
route and is triggered by the request itself, not by a timer on the search. Records are read again
three seconds after the run ended.

| A trial | Is | Because |
| --- | --- | --- |
| after whose cancel a request or a model step began | **a failure** | counted or not |
| whose run went on for more than 500 ms after a cancel that was answered `ok` | **a failure** | whatever ended it: a deadline ends a run too |
| whose step ended `aborted`, every request of it that was in flight cut by this side within 500 ms of the cancel | counted, where it landed | the cancel hit the step |
| whose step ended `aborted`, one of those requests not cut, or cut later than that | **a failure** | the call was given up, and the request went on |
| whose step ended `aborted`, one of those requests ended within that time by the server or a broken connection, or the record cannot tell by whom, and whose run ended `cancelled` | not counted | nothing shows that the cancel would have cut it |
| not counted or missed, with a request of the step still on the wire 500 ms after a cancel that was answered `ok` | **a failure** | the request went on |
| whose step ended `aborted`, its request broken off before the cancel was sent, and whose run ended `cancelled` | not counted | the cancel cut nothing |
| whose step had ended before the cancel was sent | missed | the cancel came too late |
| whose cancel was refused while the step was running | **a failure** | the service said that nothing was running |
| whose step went on to its end after the cancel | **a failure** | it was answered and not acted on |
| whose attempt failed by itself, and whose run ended `cancelled` | not counted | a 529, say: the cancel stopped the retry |

The 500 ms is half of what the harness itself waits for an adapter that does not stop (1,000 ms), and
many times what a sound run takes (3 to 24 ms live). On a loaded machine it can come near: 123 ms was
seen, and 417 ms at a load of 15.8, so run the live drill on a quiet one. The report prints the largest
over every trial. The run's end and the request's cut are each held to it: a run can end at
once while its request goes on. A reply that ends within those few milliseconds, after the cancel was
sent and before it was acted on, fails its trial.

The time from the cancel to a cut is read from a clock that is never set back, so a machine's clock
that is set back moves no verdict. One that leaps forward within a trial can: the adapter holds the
run's deadline against the machine's own clock. With 21 s or more gone at once the next request does not
leave and the trial is not counted. With 19.5 to 19.8 s gone as the step began, the adapter's own
deadline ended, within the 500 ms, a request that the product had left going after the cancel, and that
trial was counted (3 of 3, made on purpose). The time of day of both is kept for a person to read. The product's
own clock is given to it by the drill, set to the time of day as each trial begins and not set back
within it: the product cannot store a step that ends before it began. What the product does when the
machine's clock is set back is therefore not shown here, and the report says so.

Who cut a request is read from what it ended with. A request that this side stopped ends with the
reason of its own signal, or its reader was told to stop; anything else is the server's doing or the
connection's. A connection that breaks before the response headers is a request that failed, not one
that was cut. It fails its trial where the step's record says `aborted`; where the adapter says that the
connection broke (`network`) and the run ended `cancelled`, the attempt failed by itself and the trial is
not counted.

A record made before the time of a cut was kept (the live runs of 2026-12-22 and 2026-12-23) is judged
without it. Its verdict stays what it was, and each cell's line says in how many trials the time was
not recorded: those show that the request was cut, and not that it was cut in time. Nor does it hold
which requests were in flight or who cut one: it is judged by its step's last request, whoever cut it.

The result of a missed or uncounted trial is looked at too: the run ended as its
cancel was answered, and, in a judge trial, what the shops said is still shown. In an interpret trial
a shop can have been asked and not yet read, so its rows are not looked at.

Each of the six cells (step, and before the headers or mid-stream) prints its counted trials against
the planned ones. It needs all of one or two planned and all but one of more; with fewer it is not
measured, and neither is the gate. A trial is not replaced: a new try is a new run id.

"Cut" on the wire, in a trial that counts, says that this side stopped reading the reply before its
last event; in an older record it can also be that the connection broke. It does not show that the
provider heard of the cancel, or that it stopped generating or billing. A cancel during interpret
comes before any shop is read, so only the judge trials can show evidence returned.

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
- Any clause with n = 0.
