-- 0012_observation_origin: who made a price observation (unit P2-6a2, the orchestrator's rule for
-- the alert path after the second review of PR 74). A person's search reads shops and writes what
-- it read as observations, which the stream's ids point at; the watch path (the sweep's resume
-- step, the alert rules, the reference price, the watch's view) must read only the sweep's own,
-- or a search would fire an alert, confirm a drop or move a baseline. Hand-written in the
-- conventions of 0001_initial.sql (its header); once released, this file never changes.
--
-- As in 0002_phase1_state.sql, 0010_phase2_state.sql and 0011_run_detail.sql, the table changes
-- without a rebuild: one nullable column, added with ALTER TABLE … ADD COLUMN. The append-only
-- triggers of 0001 (price_observation_append_only, _kept_forever, _no_replace) stand as they are.

-- S§4.1 price_observation: NULL is the sweep's observation, and every row written before 0012
-- (only the sweep wrote observations then); `search` is a search run's (S§5.6). The value is an
-- OBSERVATION_ORIGINS value (packages/shared vocab.ts), validated at the boundary as wire is in
-- 0010, so a new origin needs no rebuild; the CHECK only refuses an empty string.
ALTER TABLE price_observation ADD COLUMN origin TEXT CHECK (origin IS NULL OR origin <> '');
