-- S§5.8 "Gone listings" (the owner's ruling of 2026-11-29): a product page confirmed gone is not
-- read again, its URL is blocked for the watches that followed it, and each looks for the product
-- again, on the same store first.
-- listing_check, beside the run of failed reads it already describes: gone_since is when the first
-- read since the last observed one found the page gone (a 404 or 410 on the page itself, or a
-- redirect of the product URL to the store's home, a collection, category or search page) and
-- gone_reason the latest such read's reason (GONE_REASONS); an observed read clears both. A gone
-- read at least an hour after gone_since confirms it: listing.gone_at is set then. moved_to is the
-- other product page of the same store the latest failed read was redirected to: a replacement
-- candidate, never a gone read; an observed read clears it.
ALTER TABLE listing_check ADD COLUMN gone_since TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', gone_since) IS gone_since
);
ALTER TABLE listing_check ADD COLUMN gone_reason TEXT CHECK (gone_reason IS NULL OR gone_reason <> '');
ALTER TABLE listing_check ADD COLUMN moved_to TEXT CONSTRAINT listing_check_gone CHECK (
  (moved_to IS NULL OR (moved_to <> '' AND length(moved_to) <= 2048))
  AND (gone_since IS NULL) = (gone_reason IS NULL)
  AND (gone_since IS NULL OR (last_read_at IS NOT NULL AND gone_since <= last_read_at))
);

-- The page URLs a watch's lookups never add back (S§5.8 "Gone listings"): one row for each watch
-- that followed a listing when its page was confirmed gone, keyed by the listing's page URL (its
-- canonical URL without the `#variant=` key a followed variant adds), with the listing and the
-- gone reason. Only the person removes a row (unblock), which also clears the listing's gone_at.
CREATE TABLE watch_blocked_url (
  id INTEGER PRIMARY KEY,
  profile_id INTEGER NOT NULL REFERENCES profile (id) ON DELETE RESTRICT,
  watch_id INTEGER NOT NULL,
  url_canonical TEXT NOT NULL CHECK (url_canonical <> '' AND length(url_canonical) <= 2048),
  listing_id INTEGER NOT NULL REFERENCES listing (id) ON DELETE RESTRICT,
  reason TEXT NOT NULL CHECK (reason <> ''),
  blocked_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', blocked_at) IS blocked_at),
  -- Also the index for "the URLs this watch blocks".
  UNIQUE (watch_id, url_canonical),
  FOREIGN KEY (watch_id, profile_id) REFERENCES watch (id, profile_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX watch_blocked_url_listing_idx ON watch_blocked_url (listing_id);
