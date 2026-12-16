-- 0013_endpoint_record_meta: what an LLM endpoint's record cannot say in its columns (unit P2-1e,
-- the orchestrator's ruling M2 on the first review of PR 75). The prices of 0010 hold numbers
-- only: not where each figure came from, not that a public list stated a price the record cannot
-- hold (so a long prompt would be priced by the first card as a known cost), not that the person
-- set a figure by hand, and not why the last probe failed. Hand-written in the conventions of
-- 0001_initial.sql (its header); once released, this file never changes.
--
-- As in 0002_phase1_state.sql and 0010 to 0012, the table changes without a rebuild: one nullable
-- column, added with ALTER TABLE … ADD COLUMN.

-- S§4.4 llm_endpoint, S§5.7 "Endpoint service": a JSON object, validated at the boundary by
-- EndpointRecordMeta (packages/shared llm.ts), as wire is in 0010, so its shape can grow without a
-- rebuild: where the context length, the output cap and the prices came from (the endpoint, a
-- public list, or the person), whether the prices are incomplete and the list's note saying why,
-- whether the capabilities or the prices were last set by hand, and the last probe's outcome (ok,
-- or its failure reason) and when it ran. NULL on a row written before 0013: nothing is known.
ALTER TABLE llm_endpoint ADD COLUMN record_meta_json TEXT CHECK (
  record_meta_json IS NULL
  OR (json_valid(record_meta_json) AND json_type(record_meta_json) = 'object')
);
