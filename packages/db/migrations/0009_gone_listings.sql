-- S§5.8 "Gone listings" (the owner's ruling of 2026-11-29, tightened by the orchestrator on
-- 2026-12-01): a product page confirmed gone is read once a week, its URL is blocked for the
-- watches that followed it, and each looks for the product again, on the same store first; a page
-- that answers again brings it back.
-- listing_check, beside the run of failed reads it already describes: gone_since is the first gone
-- read since the page last answered (a 404 or 410 on the page itself, or a redirect of the product
-- URL to the store's home, a collection, category or search page while the platform's own product
-- endpoint answered 404 or 410), gone_reason the latest such read's reason (GONE_REASONS) and
-- gone_reads how many gone reads the run holds. An observed read, or a failed one whose page
-- answered at its own URL, clears all three. GONE_CONFIRM_READS gone reads spanning at least
-- GONE_CONFIRM_SPAN_MS confirm it: listing.gone_at is set then. moved_to is the other product page
-- of the same store the latest failed read was redirected to: a replacement candidate, never a gone
-- read; an observed read clears it.
ALTER TABLE listing_check ADD COLUMN gone_since TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', gone_since) IS gone_since
);
ALTER TABLE listing_check ADD COLUMN gone_reason TEXT CHECK (gone_reason IS NULL OR gone_reason <> '');
ALTER TABLE listing_check ADD COLUMN gone_reads INTEGER CHECK (gone_reads IS NULL OR gone_reads >= 1);
ALTER TABLE listing_check ADD COLUMN moved_to TEXT CONSTRAINT listing_check_gone CHECK (
  (moved_to IS NULL OR (moved_to <> '' AND length(moved_to) <= 2048))
  AND (gone_since IS NULL) = (gone_reason IS NULL)
  AND (gone_since IS NULL) = (gone_reads IS NULL)
  AND (gone_since IS NULL OR (last_read_at IS NOT NULL AND gone_since <= last_read_at))
);

-- The brand, MPN and GTIN the listing's reads stated (S§5.4 tier 1), the latest stated value of
-- each: what a link watch whose page is gone asks the matcher for its replacement (S§5.8).
ALTER TABLE listing ADD COLUMN identifiers_json TEXT CONSTRAINT listing_identifiers CHECK (
  identifiers_json IS NULL OR (json_valid(identifiers_json) AND json_type(identifiers_json) = 'object')
);

-- A lookup asked for again while it runs (a listing of the watch confirmed gone meanwhile): each
-- request adds one (null counts as 0), and a run that ends with another value than it started with
-- is queued again instead of done, so the next run sees what the request was for.
ALTER TABLE watch ADD COLUMN lookup_generation INTEGER CHECK (
  lookup_generation IS NULL OR lookup_generation >= 1
);

-- The page URLs a watch's lookups never add back (S§5.8 "Gone listings"): one row for each watch
-- that followed a listing when its page was confirmed gone, and for each such listing (two variant
-- listings of one page are two rows), with the listing's page URL (its canonical URL without the
-- `#variant=` key a followed variant adds) and the gone reason. The listing coming back (an
-- answering read) or the person's unblock removes every row of that listing, for every watch.
CREATE TABLE watch_blocked_url (
  id INTEGER PRIMARY KEY,
  profile_id INTEGER NOT NULL REFERENCES profile (id) ON DELETE RESTRICT,
  watch_id INTEGER NOT NULL,
  url_canonical TEXT NOT NULL CHECK (url_canonical <> '' AND length(url_canonical) <= 2048),
  listing_id INTEGER NOT NULL REFERENCES listing (id) ON DELETE RESTRICT,
  reason TEXT NOT NULL CHECK (reason <> ''),
  blocked_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', blocked_at) IS blocked_at),
  -- Also the index for "the URLs this watch blocks".
  UNIQUE (watch_id, listing_id),
  FOREIGN KEY (watch_id, profile_id) REFERENCES watch (id, profile_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX watch_blocked_url_listing_idx ON watch_blocked_url (listing_id);
