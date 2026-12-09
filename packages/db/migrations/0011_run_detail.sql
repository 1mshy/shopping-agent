-- 0011_run_detail: what keeps a harness run's row honest when its process dies (unit P2-3b). The
-- run table of 0001 has no place for who is recording a run or why a run was closed by someone
-- other than the harness, so a run left `running` by a dead process could neither be told from a
-- live one nor be closed with a reason. Hand-written in the conventions of 0001_initial.sql (its
-- header); once released, this file never changes.
--
-- As in 0002_phase1_state.sql and 0010_phase2_state.sql, the table changes without a rebuild: one
-- nullable column, added with ALTER TABLE … ADD COLUMN.

-- S§4.4 run, as job_run.detail_json is for a scheduled job (S§5.8): while the run is `running`, the
-- recording process's instance id and its heartbeat (`{"instance": …, "heartbeatAt": …}`), which
-- tell a live run from one a dead process left; once a run left that way is closed `failed`, why
-- (`{"error": "interrupted: …"}`). NULL on a run the harness ended, and on a row written before
-- 0011 (not recorded).
ALTER TABLE run ADD COLUMN detail_json TEXT CHECK (
  detail_json IS NULL OR (json_valid(detail_json) AND json_type(detail_json) = 'object')
);
