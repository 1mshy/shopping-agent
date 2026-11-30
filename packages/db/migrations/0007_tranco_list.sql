-- S§5.5 store trust: the operator's local copy of one Tranco top-1M list (tranco-list.eu, pay-level
-- domains), imported offline by `dist/import-tranco.mjs`. The server never downloads a list. An
-- import replaces both tables in one transaction, so a lookup sees one whole list or the one before.

-- The list the ranks come from, as the operator named it: at most one row.
CREATE TABLE tranco_list (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  list_id TEXT NOT NULL CHECK (list_id <> '' AND length(list_id) <= 16 AND list_id NOT GLOB '*[^A-Z0-9]*'),
  list_date TEXT NOT NULL CHECK (date(list_date) IS list_date),
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 1 AND 1000000),
  imported_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', imported_at) IS imported_at)
) STRICT;

-- One row per ranked domain, keyed by domain for the store lookup: a single B-tree, no rowid.
CREATE TABLE tranco_rank (
  domain TEXT NOT NULL PRIMARY KEY CHECK (
    length(domain) <= 253 AND domain GLOB '?*.?*' AND domain = lower(domain)
  ),
  rank INTEGER NOT NULL CHECK (rank BETWEEN 1 AND 1000000)
) STRICT, WITHOUT ROWID;
