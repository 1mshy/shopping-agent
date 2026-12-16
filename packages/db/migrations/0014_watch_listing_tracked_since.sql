-- 0014_watch_listing_tracked_since: when a watch began tracking a listing (unit P2-F4, the
-- follow-up of PR 74's review). Since Phase 2 a search can write a listing row days before any
-- watch follows it, so `listing.first_seen_at` no longer says when the sweep began following it;
-- currency steering's 24 h (S§5.2 "Currency steering") ran from the wrong instant. Hand-written in
-- the conventions of 0001_initial.sql (its header); once released, this file never changes.
--
-- As in 0002_phase1_state.sql and 0010 to 0013, the table changes without a rebuild: one nullable
-- column, added with ALTER TABLE … ADD COLUMN, then filled for the rows that exist. watch_listing
-- has no trigger; its index and keys stand as they are.

-- S§4.2 watch_listing: the instant the row last took the role `tracked` (written on an insert as
-- tracked, and on a change to tracked from another role; a write that keeps it tracked leaves it).
-- NULL on a row that was never tracked. A timestamp in the form of 0001, so text order is time order.
ALTER TABLE watch_listing ADD COLUMN tracked_since TEXT CHECK (
  strftime('%Y-%m-%dT%H:%M:%fZ', tracked_since) IS tracked_since
);

-- A tracked row written before 0014: the later of when its listing was first seen and when its
-- watch was made (a watch cannot have followed a listing before it existed; before Phase 2 the
-- watch made its listing, so this is the instant the sweep used until now). Both columns are
-- CHECKed to the one form above, so comparing them as text compares them as instants.
UPDATE watch_listing SET tracked_since = (
  SELECT CASE WHEN l.first_seen_at > w.created_at THEN l.first_seen_at ELSE w.created_at END
  FROM listing l, watch w
  WHERE l.id = watch_listing.listing_id AND w.id = watch_listing.watch_id
)
WHERE role = 'tracked';
