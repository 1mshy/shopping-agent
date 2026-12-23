# evals/search

The live search eval (S§5.16, plan P2 workstream 9): it runs searches of the gold search set through the server's own search service, records each one, and grades the records. **What each figure means is in [`../gold/sets/search-v1/README.md`](../gold/sets/search-v1/README.md).**

| Path | What |
|---|---|
| `run.ts` | The runner. A person starts it; it contacts stores, the Shopify Catalog, the search engines and the model provider. No test and no CI job runs it, and it refuses when `CI` is set |
| `report.ts` | Grades a recorded run again, offline, with a labelled review file if there is one |
| `build-set.ts` | Regenerates the set from matcher-v1 |
| `compose.loopback.yaml` | Publishes the SearXNG add-on on 127.0.0.1:18888 for the runner |
| `lib/live.ts` | One search through `createRuntime`; the only module that contacts anything |
| `lib/page.ts` | The page a listing is counted under |
| `lib/pages.ts` | What the stores answered, kept for the reviewer: the recorder around the runtime's network, the answers each price was read from, and their file |
| `lib/excerpt.ts` | The pieces of an answer shown beside a price |
| `lib/commit.ts` | The commit of a checkout, by `git rev-parse HEAD` and `git status` |
| `lib/graders.ts`, `lib/review.ts` | Pure functions over the records; the hand-review file and its rescoring |
| `test/` | Synthetic records and scripted shops only: no network, no model |

## Running it

Node 26, from the repository root. The key is read from the environment. It is never printed. Nothing under `evals/out/` is written when it holds the key as given, or the base64 of the key alone (padded, unpadded or URL-safe). That check does not see the key inside a larger base64 (of `Bearer <key>`, say), in another case, or split by a JSON escape. `report.ts` makes the same check only when `CLAUDE_API_KEY` is in its environment (`node --env-file=.env evals/search/report.ts <run id>`), and the report says when it was not. While a run with a model goes on, a temporary folder readable by you alone, `dasher-search-eval-*` in the system's temporary directory (`$TMPDIR` on macOS, else `/tmp`), holds the key encrypted, with the key that opens it beside it, as an install does. The run deletes it at the end; after a hard kill, delete it yourself.

```sh
docker compose -p dasher-eval -f docker/compose.yaml -f evals/search/compose.loopback.yaml \
  --profile searxng up -d --wait searxng
export SEARXNG_URL=http://127.0.0.1:18888

# See what would run, contacting nothing:
node evals/search/run.ts --run dev-1 --model claude-haiku-5-5 --dry-run
# The dev split:
node --env-file=.env evals/search/run.ts --run dev-1 --model claude-haiku-5-5 \
  --max-searches 351 --pace-ms 360000
# The held-out split, once, after the judge is frozen:
node --env-file=.env evals/search/run.ts --run heldout-1 --model claude-haiku-5-5 \
  --split heldout --spend-heldout --max-searches 171 --pace-ms 360000

docker compose -p dasher-eval down -v
```

Run it again with the same `--run` id to go on where it stopped. Recorded searches are skipped, and a changed setup is refused, products, markets and commit included. `--pace-ms` may change: the report lists the pace of every invocation. A start refused because the model's price could not be read does not bind the run id: try it again with `--allow-unknown-cost`. Local changes are refused too (`--allow-dirty` runs anyway, and the report says so), so run a long pass from a checkout nobody edits. A last line cut short by a kill is moved to `searches.jsonl.partial`; a bad line anywhere else stops the run. Ctrl-C stops after the search that is running. Run `node evals/search/run.ts` with no arguments for every option.

- **Spend.** `--cap-usd` (default 1.00) bounds one invocation's model spend: no search starts unless its worst case, USD 0.03, still fits. An unknown cost is booked at the worst case. Each invocation also probes two endpoints first, and books what they cost. The default assumes searches cost what the smoke runs measured (USD 0.00027 to 0.00028, n = 6): 351 of them would then cost about USD 0.10. If they cost the gate's USD 0.01 it stops after about 97, and if every cost is unknown after 32. If the model's price cannot be read the runner refuses to start, since the server would then enforce no cap either; `--allow-unknown-cost` runs anyway.
- **Time.** Searches never overlap. The server allows each search engine 20 queries an hour and a search takes 2, so after the first ten searches the runner waits for the buckets: about 10 searches an hour, which makes a full dev pass take about a day and a half. An engine that refuses (a CAPTCHA, too many requests) is left alone for 10 minutes or more by the server's own rule, and is not waited for: searches go without it meanwhile, as an install's would, and `searchesWithAnEngineNotAsked` and `searchesWithNoEngineAnswering` count them, of `searchesWithWebSearchOn` (the searches whose coverage record lists an engine). Read those two, and `searchesWithNoListingFromWebSearch` beside them, before any other figure. That one counts the searches in which no engine's hit became a listing to read, whatever the reason: no engine answered, or every hit was dropped. Every store such a search shows came from another source, here the Catalog. `webSearchHitsDropped` gives the hits the candidate filter dropped, by its reasons, over all searches (`duplicate` is a second hit for one page, so no loss). In the smoke runs of 2026-12-22 (6 searches) DuckDuckGo refused the first search and Brave the fifth, which came 5 s after the one before it. `--pace-ms 360000` spreads the searches at the buckets' own rate instead of sending the first ten at once. `--no-engine-wait` does not wait for the buckets either.
- **The held-out split.** Starting it writes `evals/out/search/heldout-spent.json`, and a second held-out run id is refused without `--spend-heldout-again`. That file is local to one checkout: the ledger (`docs/orchestration.md`) is the real record.
- **State.** Every search has its own fresh database and runtime, so a trial never reads what an earlier one stored. `--keep-query-cache` carries the 24 h web-search cache from one search to the next within an invocation, as one install would; speed and repeat agreement are then not measured. Host pacing, back-offs and engine buckets always carry over, between runs too (`politeness.json`).

## Output

`evals/out/search/<run id>/` (gitignored): `manifest.json`, `searches.jsonl` (one line a search; one that could not be recorded leaves a line of kind `unrecordable`, counts as a violation and is not run again), `report.txt`, `report.json` and `review.json` (with `review-current.json`, `review-current-2.json` and so on where labels had to be kept).

**`pages/<query id>.<trial>.json.gz`: what the stores answered in one search**, so that a price can be checked after the shop has changed it. Every search has one, since the sample is drawn after the run. It holds:

- `answers`: each request to a store, with its address, the address that answered, the status, the content type, the time, the value of the `cart_currency` cookie (what states the currency of a Shopify price) and the decoded text. A text is left out, with the reason, when it is no text (`not_text`), when it did not arrive whole (`not_whole`: no price came of it) or when the search had already kept 128 MiB (`over_cap`).
- `reads`: each stored price with the answers it came from (`from`, places in `answers`). These are found by running the product's own readers again over the kept answers once the search has ended, in memory: `reproduced` is true only when they give the same currency, amounts, method and candidates. No request is made for it, and the search's time is taken before it.

Not kept: any answer of the Shopify Catalog or of a store's catalog search, request headers, other response headers, other cookies. A page can still hold what the shop wrote into it for this visitor (a session token, a region guessed from the address), so the folder stays on this machine. No model reads any of it. A search whose pages could not be written is recorded without them, and the run's output says so. Recorded pages gave at most about 1.4 MB a search and 240 MB for the 171 held-out searches, counting every store request as a full page; delete `pages/` once the labels are done. To see an answer whole:

```sh
gunzip -c evals/out/search/<run id>/pages/<query id>.<trial>.json.gz \
  | node -p 'JSON.parse(fs.readFileSync(0, "utf8")).answers[3].text'
```

## Labelling

`review.json` holds two samples, the listings asked for their identity (`inIdentitySample`) and the offers asked for their price, and every pair, with empty `label` fields and the rule in `review.rule`. Fill in every label a gate needs, since one blank leaves that gate not measured, then `review.reviewerId` (an opaque handle, never a name) and `review.reviewedAt`, and run `node evals/search/report.ts <run id>`. Review soon after the run: prices are judged as they were read (below), but the best offer has to be found on the day. Let the run finish first: the file carries a fingerprint of the searches it was made from, and labels of an earlier state are refused. No file with a label in it is overwritten, so the current sample is then written to the first free one of `review-current.json`, `review-current-2.json` and so on. The report names that file: label it and pass it with `--labels`. A review file that is not valid, or is another run's, withholds the three label gates with its reason and changes no other figure.

**A price is judged as it stood when it was read.** Each price asked for, and each headline, has a `read`: when `kept`, the answers it was read from (`place` is the number to give the command above, `file` the file) and `excerpts` of them, at most 6,000 characters:

- `source`: the text as the shop sent it, around the figure. For a Shopify product this is the variant's entry, whose `price` is in hundredths whatever the currency (`15999` is 159.99, `2288000` is ¥22,880).
- `visible`: what a buyer saw around the figure, where a page was read; `visible_other`: the first other prices a buyer saw. `inVisibleText: false` says that the page's visible text does not hold the price: look at the whole answer before saying yes. It is null when no page was read, as for most Shopify products, where only the shop's product data was asked for.

The excerpts are chosen by code around the figure the product stored, so they can show that it is there and not that it is the right one: that is the label. `reproduced: false` says that the readers did not give the price again, and lists everything its shop had answered by then. With `kept: false` there is only the page of today. The excerpts are a shop's text, and whatever shows them must draw them as plain text.

**Choose the sample sizes before labelling.** `--identity-sample` and `--price-sample` (a number or `all`, default 50) go to `run.ts`, or to `report.ts` once the run is done, which then writes a new file to label. "How many labels a gate needs" in the set's README gives the numbers: 50 can establish identity precision, but not price correctness. **Write both sizes down before the run starts** (in the ledger, beside the run id). The units come in one fixed order, so a smaller sample is the first part of a larger one. Whoever sees labels first can therefore pick the size that passes, by labelling more until the limit clears the gate or by cutting the sample before the first wrong label. So the report lists every review file in the run's folder with its sizes, its labels and the figures it gives, and says which one it graded. A file that cannot be graded, as one whose reviewer handle was blanked, is listed with the sizes and the number of labels it holds and the reason, without figures. A file that was deleted, renamed (`review.json.bak`), moved to a subfolder or kept elsewhere is not listed, so the list is no control by itself: the sizes written in the ledger before the run are. A labelled file is always graded by the sizes it was drawn with, and one whose sizes were edited is refused.

A label is of a unit, and a unit is named by its page key. So the report says what graded it: the version of the page key (`PAGE_KEY_VERSION`), the review file's format version, and the commit of the checkout the report was made from (`-dirty` with local changes, `unknown` when git does not say). The commit in its first line is the run's. Labels are refused when the run went on, and when a change to its records changed its listings, offers or headlines, or which listings are exact.

The file is `evals/review`'s format with the changes its README asks for here (a label per listing, stores by host, unlabelled means unreviewed), so it has its own format version (6) and `evals/review/rescore.ts` does not read it. Version 6 is version 5 with `read` on every price: a version 5 file is still graded, its labels count, and it is left as it is.
