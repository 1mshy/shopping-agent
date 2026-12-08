-- 0010_phase2_state: the state Phase 2 persists (plan, Phase 2; unit P2-0b): the LLM endpoint's
-- wire, name, prices and circuit breaker; the search run's raw input, market and times; the durable
-- log of a search's progress stream, which the SSE reconnect route replays; the web-search query
-- cache and the per-engine token buckets. Hand-written in the conventions of 0001_initial.sql (its
-- header); once released, this file never changes.
--
-- As in 0002_phase1_state.sql, the tables of 0001 change without a table rebuild:
-- * Only ALTER TABLE … ADD COLUMN, so every column added to them is nullable (a NOT NULL column
--   needs a default, and no column has one). NULL in such a column is a value the column states
--   (disabled_at: in use; cancel_requested_at: no cancel asked) or, on a row written before 0010,
--   "not recorded". A BEFORE INSERT trigger makes a new row state what a NOT NULL column would
--   (llm_endpoint_complete, search_run_intake_complete), as watch_intake_complete does.
-- * A rule over several new columns is a CHECK on the last of them (SQLite treats a column CHECK as
--   a table CHECK, and tests it against every existing row when the column is added), written so
--   that a row from before 0010, whose new columns are all null, passes it.
-- * ON DELETE CASCADE only for a part of its parent (a search event of its run); RESTRICT for
--   every profile_id.

-- S§4.4 llm_endpoint, S§5.7. wire is an LLM_WIRES value (packages/shared vocab.ts), validated at the
-- boundary like the role, so a new wire needs no rebuild. name is the label the UI shows.
-- created_at and updated_at are when the endpoint was saved and last changed; disabled_at is set
-- while it is switched off (kept, so it can be switched on again). No build wrote an endpoint
-- before 0010; a row that did exist keeps nulls here, and the times are ordered only where both
-- are known.
ALTER TABLE llm_endpoint ADD COLUMN wire TEXT CHECK (wire IS NULL OR wire <> '');
ALTER TABLE llm_endpoint ADD COLUMN name TEXT CHECK (name IS NULL OR name <> '');
ALTER TABLE llm_endpoint ADD COLUMN created_at TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at
);
ALTER TABLE llm_endpoint ADD COLUMN updated_at TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at
);
ALTER TABLE llm_endpoint ADD COLUMN disabled_at TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', disabled_at) IS disabled_at
) CONSTRAINT llm_endpoint_times CHECK (
  (updated_at IS NULL OR created_at IS NULL OR updated_at >= created_at)
  AND (disabled_at IS NULL OR created_at IS NULL OR disabled_at >= created_at)
);

-- S§5.7 "Cost": settings prices, used when the provider reports no cost (always on the Anthropic
-- wire). Each is an integer in nano-units (10^-9 of the major unit) of price_currency per million
-- tokens, so USD 0.10 per million tokens is 100000000 and a call's cost is computed exactly in
-- integers, in the unit of the run's cost and spend cap (S§4.4). Input, output, cache read and cache
-- write are priced apart. NULL is an unknown price, never zero (a free component is 0): a call that
-- needs it has an unknown cost unless the provider reports one. A price needs the currency. The
-- currency may stand without a price: it is the endpoint's billing currency, and a cost the
-- provider reports is read in it.
ALTER TABLE llm_endpoint ADD COLUMN price_currency TEXT CHECK (
  price_currency IS NULL OR price_currency GLOB '[A-Z][A-Z][A-Z]'
);
ALTER TABLE llm_endpoint ADD COLUMN input_price_nanos_per_mtok INTEGER CHECK (
  input_price_nanos_per_mtok IS NULL OR input_price_nanos_per_mtok BETWEEN 0 AND 9007199254740991
);
ALTER TABLE llm_endpoint ADD COLUMN output_price_nanos_per_mtok INTEGER CHECK (
  output_price_nanos_per_mtok IS NULL OR output_price_nanos_per_mtok BETWEEN 0 AND 9007199254740991
);
ALTER TABLE llm_endpoint ADD COLUMN cache_read_price_nanos_per_mtok INTEGER CHECK (
  cache_read_price_nanos_per_mtok IS NULL
  OR cache_read_price_nanos_per_mtok BETWEEN 0 AND 9007199254740991
);
ALTER TABLE llm_endpoint ADD COLUMN cache_write_price_nanos_per_mtok INTEGER CHECK (
  cache_write_price_nanos_per_mtok IS NULL
  OR cache_write_price_nanos_per_mtok BETWEEN 0 AND 9007199254740991
);
-- The optional second rate card (Claude Haiku 5.5 above 100K prompt tokens): a call whose prompt
-- (the normalised input, cached tokens included) is longer than tier2_threshold_tokens is priced by
-- the four tier2 prices, every component of it. The card is whole or absent, and only beside a whole
-- first card.
ALTER TABLE llm_endpoint ADD COLUMN tier2_threshold_tokens INTEGER CHECK (
  tier2_threshold_tokens IS NULL OR tier2_threshold_tokens BETWEEN 1 AND 9007199254740991
);
ALTER TABLE llm_endpoint ADD COLUMN tier2_input_price_nanos_per_mtok INTEGER CHECK (
  tier2_input_price_nanos_per_mtok IS NULL
  OR tier2_input_price_nanos_per_mtok BETWEEN 0 AND 9007199254740991
);
ALTER TABLE llm_endpoint ADD COLUMN tier2_output_price_nanos_per_mtok INTEGER CHECK (
  tier2_output_price_nanos_per_mtok IS NULL
  OR tier2_output_price_nanos_per_mtok BETWEEN 0 AND 9007199254740991
);
ALTER TABLE llm_endpoint ADD COLUMN tier2_cache_read_price_nanos_per_mtok INTEGER CHECK (
  tier2_cache_read_price_nanos_per_mtok IS NULL
  OR tier2_cache_read_price_nanos_per_mtok BETWEEN 0 AND 9007199254740991
);
ALTER TABLE llm_endpoint ADD COLUMN tier2_cache_write_price_nanos_per_mtok INTEGER CHECK (
  tier2_cache_write_price_nanos_per_mtok IS NULL
  OR tier2_cache_write_price_nanos_per_mtok BETWEEN 0 AND 9007199254740991
) CONSTRAINT llm_endpoint_price_currency CHECK (
  price_currency IS NOT NULL
  OR (
    input_price_nanos_per_mtok IS NULL
    AND output_price_nanos_per_mtok IS NULL
    AND cache_read_price_nanos_per_mtok IS NULL
    AND cache_write_price_nanos_per_mtok IS NULL
  )
) CONSTRAINT llm_endpoint_second_card CHECK (
  (tier2_threshold_tokens IS NULL) = (tier2_input_price_nanos_per_mtok IS NULL)
  AND (tier2_threshold_tokens IS NULL) = (tier2_output_price_nanos_per_mtok IS NULL)
  AND (tier2_threshold_tokens IS NULL) = (tier2_cache_read_price_nanos_per_mtok IS NULL)
  AND (tier2_threshold_tokens IS NULL) = (tier2_cache_write_price_nanos_per_mtok IS NULL)
  AND (
    tier2_threshold_tokens IS NULL
    OR (
      input_price_nanos_per_mtok IS NOT NULL
      AND output_price_nanos_per_mtok IS NOT NULL
      AND cache_read_price_nanos_per_mtok IS NOT NULL
      AND cache_write_price_nanos_per_mtok IS NOT NULL
    )
  )
);

-- S§5.7 capability probe: when it last filled capabilities_json (run on save and on demand; the
-- record may then be edited by hand). A probe that ran left a record.
ALTER TABLE llm_endpoint ADD COLUMN capabilities_probed_at TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', capabilities_probed_at) IS capabilities_probed_at
) CONSTRAINT llm_endpoint_probe CHECK (
  capabilities_probed_at IS NULL OR capabilities_json IS NOT NULL
);

-- S§5.7 "Reliability": the per-endpoint circuit breaker (3 consecutive failures open it for 300 s;
-- the numbers are the harness's, not the schema's). consecutive_failures counts the failed calls
-- since the last success (a refusal is not a failure); last_failure_at is the latest failure;
-- breaker_open_until is set when the breaker opens, after that failure, and calls to the endpoint
-- wait until then. The next call after it is a trial: a success sets the count to 0 and clears
-- breaker_open_until, a failure opens it again. The breaker lives in the row, so it holds across
-- restarts and for every process that calls the endpoint.
ALTER TABLE llm_endpoint ADD COLUMN consecutive_failures INTEGER CHECK (
  consecutive_failures IS NULL OR consecutive_failures BETWEEN 0 AND 9007199254740991
);
ALTER TABLE llm_endpoint ADD COLUMN last_failure_at TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', last_failure_at) IS last_failure_at
);
ALTER TABLE llm_endpoint ADD COLUMN breaker_open_until TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', breaker_open_until) IS breaker_open_until
) CONSTRAINT llm_endpoint_breaker CHECK (
  (coalesce(consecutive_failures, 0) = 0 OR last_failure_at IS NOT NULL)
  AND (
    breaker_open_until IS NULL
    OR (
      coalesce(consecutive_failures, 0) >= 1
      AND last_failure_at IS NOT NULL
      AND breaker_open_until > last_failure_at
    )
  )
);

-- Endpoints are assigned per role (S§5.7): at most one endpoint in use per role, so "the endpoint
-- for the judge" has one answer. Switching one off (disabled_at) frees its role; replacing the
-- endpoint of a role switches the old one off and saves the new one in one transaction.
CREATE UNIQUE INDEX llm_endpoint_role_idx ON llm_endpoint (role) WHERE disabled_at IS NULL;

CREATE TRIGGER llm_endpoint_complete BEFORE INSERT ON llm_endpoint
WHEN NEW.wire IS NULL OR NEW.name IS NULL OR NEW.created_at IS NULL OR NEW.updated_at IS NULL
  OR NEW.consecutive_failures IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a new llm endpoint states its wire, name, times and failure count (S§4.4)');
END;

-- S§4.2 search_run. input is what the user typed (a name, a description or a link), as typed. The
-- market is the one the request ran under (S§2.3: country, currency and language, as the settings
-- stated them when it was saved), so a retry, a reconnect and the result board read the request as
-- it was asked; currency is the desired currency (the market's), never `unknown`. All three or
-- none. created_at is when the search was saved (S§2.9), ended_at when it reached completed,
-- cancelled or failed, and cancel_requested_at when the cancel door asked it to stop (S§6: no
-- further calls after it; the run ends cancelled with its partial evidence). On a row written
-- before 0010 all of them are null and may stay so; a new search states its input, time and market
-- (trigger search_run_intake_complete), and is ended exactly when it has finished.
ALTER TABLE search_run ADD COLUMN input TEXT CHECK (
  input IS NULL OR (input <> '' AND length(input) <= 4096)
);
ALTER TABLE search_run ADD COLUMN country TEXT CHECK (country IS NULL OR country GLOB '[A-Z][A-Z]');
ALTER TABLE search_run ADD COLUMN currency TEXT CHECK (
  currency IS NULL OR currency GLOB '[A-Z][A-Z][A-Z]'
);
-- A BCP 47 tag in its canonical form (LanguageTag, packages/shared settings.ts).
ALTER TABLE search_run ADD COLUMN language TEXT CHECK (
  language IS NULL OR (language <> '' AND length(language) <= 35)
) CONSTRAINT search_run_market CHECK (
  (country IS NULL) = (currency IS NULL) AND (country IS NULL) = (language IS NULL)
);
ALTER TABLE search_run ADD COLUMN created_at TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at
);
ALTER TABLE search_run ADD COLUMN ended_at TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', ended_at) IS ended_at
);
ALTER TABLE search_run ADD COLUMN cancel_requested_at TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', cancel_requested_at) IS cancel_requested_at
) CONSTRAINT search_run_times CHECK (
  (ended_at IS NULL OR status IN ('completed', 'cancelled', 'failed'))
  AND (created_at IS NULL OR (ended_at IS NOT NULL) = (status IN ('completed', 'cancelled', 'failed')))
  AND (ended_at IS NULL OR created_at IS NULL OR ended_at >= created_at)
  AND (cancel_requested_at IS NULL OR created_at IS NULL OR cancel_requested_at >= created_at)
);

CREATE TRIGGER search_run_intake_complete BEFORE INSERT ON search_run
WHEN NEW.input IS NULL OR NEW.created_at IS NULL OR NEW.country IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a new search run has its input, creation time and market (S§2.9)');
END;

-- The parent key of search_event's (search_run_id, profile_id), so an event cannot name another
-- profile's run. An index, because 0001's table has no UNIQUE (id, profile_id) and adding a table
-- constraint would rebuild it.
CREATE UNIQUE INDEX search_run_id_profile_idx ON search_run (id, profile_id);

-- S§5.6 "Progress stream": the durable log of a search's SSE events, one row per event, written as
-- the event is sent, so the reconnect route replays every event after the client's last id from
-- here, whichever process ran the search. seq is the SSE id: it starts at 1 and rises by 1 per run,
-- and `end` is the last event (trigger search_event_in_sequence). event is the StreamEvent kind
-- (block, patch, end: the set S§5.6 fixes, checked here because the trigger reads `end`);
-- payload_json is the rest of the StreamEvent (packages/shared stream.ts) without `event` and
-- `seq`: {blockId, block}, {blockId, ops} or {status, coverage}.
-- Append-only: never updated or replaced. An event is part of its run: it is deleted with the run
-- (CASCADE) and never on its own while the run exists, so a replay never has a gap.
CREATE TABLE search_event (
  id INTEGER PRIMARY KEY,
  search_run_id INTEGER NOT NULL,
  profile_id INTEGER NOT NULL REFERENCES profile (id) ON DELETE RESTRICT,
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  event TEXT NOT NULL CHECK (event IN ('block', 'patch', 'end')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  -- The replay key: a run's events after a seq, in order.
  UNIQUE (search_run_id, seq),
  FOREIGN KEY (search_run_id, profile_id) REFERENCES search_run (id, profile_id) ON DELETE CASCADE
) STRICT;

CREATE TRIGGER search_event_append_only BEFORE UPDATE ON search_event
BEGIN
  SELECT RAISE(ABORT, 'search_event is append-only (S§5.6)');
END;

-- The cascade from a deleted run deletes after the run row is gone, so it passes.
CREATE TRIGGER search_event_kept BEFORE DELETE ON search_event
WHEN EXISTS (SELECT 1 FROM search_run WHERE id = OLD.search_run_id)
BEGIN
  SELECT RAISE(ABORT, 'a search event is kept while its run exists (S§5.6)');
END;

-- Also on (search_run_id, seq): a REPLACE with a new id would delete the event it collides with.
CREATE TRIGGER search_event_no_replace BEFORE INSERT ON search_event
WHEN EXISTS (
  SELECT 1 FROM search_event
  WHERE id = NEW.id OR (search_run_id = NEW.search_run_id AND seq = NEW.seq)
)
BEGIN
  SELECT RAISE(ABORT, 'search_event is never replaced (S§5.6)');
END;

-- No gap and nothing after the end. A seq the run already has is search_event_no_replace's.
CREATE TRIGGER search_event_in_sequence BEFORE INSERT ON search_event
WHEN NEW.seq > (
  SELECT coalesce(max(seq), 0) + 1 FROM search_event WHERE search_run_id = NEW.search_run_id
)
OR EXISTS (SELECT 1 FROM search_event WHERE search_run_id = NEW.search_run_id AND event = 'end')
BEGIN
  SELECT RAISE(ABORT, 'search events are numbered from 1 without a gap, and end is last (S§5.6)');
END;

-- S§5.3 "Search-provider interface": the 24-hour web-search cache, one entry per provider,
-- normalised query and market (the country and language the request was asked under; a web search
-- takes no currency), with the results as the provider returned them (a list), which engines
-- answered, and when they were fetched. An entry older than 24 hours is not used, and is deleted
-- by time. Install-wide: a query carries no profile.
-- No Shopify Catalog payload is ever written here, or anywhere in this database: its terms (S§5.3)
-- hold Catalog prices and availability at most 10 minutes and metadata at most 24 hours, in
-- memory, and forbid writing a Catalog payload to the product database. The Catalog is not a
-- web-search provider.
CREATE TABLE search_query_cache (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider <> '' AND length(provider) <= 64),
  query_key TEXT NOT NULL CHECK (query_key <> '' AND length(query_key) <= 512),
  country TEXT NOT NULL CHECK (country GLOB '[A-Z][A-Z]'),
  language TEXT NOT NULL CHECK (language <> '' AND length(language) <= 35),
  results_json TEXT NOT NULL CHECK (json_valid(results_json) AND json_type(results_json) = 'array'),
  engines_json TEXT NOT NULL CHECK (json_valid(engines_json) AND json_type(engines_json) = 'array'),
  fetched_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', fetched_at) IS fetched_at),
  UNIQUE (provider, query_key, country, language)
) STRICT;

-- Entries past their 24 hours, to delete.
CREATE INDEX search_query_cache_fetched_idx ON search_query_cache (fetched_at);

-- S§5.3: the token bucket of one search engine, by its provider-qualified name (`searxng:brave`,
-- `tavily`), starting at 20 queries an hour, and the 600 s back-off after a TooManyRequests. tokens
-- is the bucket's level in whole queries; refilled_at is the instant the level was last brought up
-- to date. A refill adds floor(elapsed / interval) tokens, up to the bucket's size, and moves
-- refilled_at on by that many whole intervals (to now when the bucket is full), so the level is
-- exact in integers. No query is sent to the engine before backoff_until. Install-wide, kept across
-- restarts like host_pacing.
CREATE TABLE search_engine_bucket (
  engine TEXT NOT NULL PRIMARY KEY CHECK (engine <> '' AND length(engine) <= 128),
  tokens INTEGER NOT NULL CHECK (tokens BETWEEN 0 AND 1000000),
  refilled_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', refilled_at) IS refilled_at),
  backoff_until TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', backoff_until) IS backoff_until)
) STRICT;
