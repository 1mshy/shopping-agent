-- 0022_llm_endpoint_health: one health notice per outage, and a "down" that can end (unit P2-H7,
-- S§5.7 "Reliability"). Hand-written in the conventions of 0001_initial.sql (its header); once
-- released, this file never changes. As in 0018 to 0021, nullable columns with no rebuild.

-- S§4.4 llm_endpoint: when a model call to it last worked. A counted failure and a run of the health
-- job that finds something against it clear it, so while it is set nothing newer speaks against it.
-- NULL: nothing shows that it works.
ALTER TABLE llm_endpoint ADD COLUMN worked_at TEXT CHECK (
  worked_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', worked_at) IS worked_at
);

-- What the health job holds the endpoint to be: {"down", "reason", "since", "told", "leftOut"}. `down`:
-- as last found; `reason`: why, as last found, null where that is not known; `since`: when that began;
-- `told`: whether the last notice that named it said "down"; `leftOut`: true where a later notice has
-- not named it. NULL: up, and nothing was told that is not so.
ALTER TABLE llm_endpoint ADD COLUMN health_json TEXT CHECK (
  health_json IS NULL OR (json_valid(health_json) AND json_type(health_json) = 'object')
);

-- An outage open under the old notices goes on: their keys, llm-endpoint:<id>:<created_at>:<n>:<down|up>,
-- were the only record of what was told. Nothing reads them after this.
UPDATE llm_endpoint SET health_json = (
  SELECT CASE WHEN e.key LIKE '%:down' THEN
    json_object('down', json('true'), 'reason', NULL, 'since', e.created_at, 'told', json('true')) END
  FROM notification_event e
  WHERE e.profile_id = 1
    AND e.key LIKE 'llm-endpoint:' || llm_endpoint.id || ':' || llm_endpoint.created_at || ':%'
  ORDER BY e.id DESC LIMIT 1
);
