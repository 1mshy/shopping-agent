-- 0018_watch_listing_asks: which of its own page's listings speaks for a link watch (unit P2-C2-f2,
-- after PR 130's review). A replacement found for a dead page alerts when it reads as not new only
-- if the page the watch was made for was not new either (S§5.8 "Goods that are not new"). Until now,
-- once the person followed none of that page's listings, the one *followed* last said it, by
-- `tracked_since`: the refurbished one they kept to the end was passed over for a new one begun
-- after it and left first, and a clock that stepped back could change the answer. What the person
-- did is recorded when they do it instead. Hand-written in the conventions of 0001_initial.sql (its
-- header); once released, this file never changes.
--
-- As in 0014 and 0017, one nullable column with no rebuild, then a fill for the rows that exist.

-- S§4.2 watch_listing: 1 on a listing of a link watch's own page, added by the person, whose
-- condition says what the watch asks for once they follow none of that page's listings; NULL on
-- every other row. While they follow one or more, those say it, whatever this column holds. Written
-- by the person's own acts only, with the role they change (watches/service.ts); a page going,
-- coming back or being replaced leaves it.
ALTER TABLE watch_listing ADD COLUMN asks INTEGER CHECK (asks = 1);

-- Rows from before 0018: the listings that speak today keep speaking, so nothing changes on the day.
-- Of a link watch's own page (the address without its `#variant=` key), those followed, or, where
-- none is followed, those followed last, a tie included.
WITH own AS (
  SELECT wl.id, wl.watch_id, wl.role, coalesce(wl.tracked_since, '') AS since
  FROM watch_listing wl
  JOIN watch w ON w.id = wl.watch_id
  JOIN listing l ON l.id = wl.listing_id
  WHERE w.kind = 'product' AND wl.added_by = 'user'
    AND CASE WHEN instr(l.url_canonical, '#variant=') > 0
             THEN substr(l.url_canonical, 1, instr(l.url_canonical, '#variant=') - 1)
             ELSE l.url_canonical END
      = CASE WHEN instr(w.input, '#variant=') > 0
             THEN substr(w.input, 1, instr(w.input, '#variant=') - 1)
             ELSE w.input END
)
UPDATE watch_listing SET asks = 1 WHERE id IN (
  SELECT o.id FROM own o
  WHERE o.role = 'tracked'
     OR (NOT EXISTS (SELECT 1 FROM own t WHERE t.watch_id = o.watch_id AND t.role = 'tracked')
         AND o.since = (SELECT max(n.since) FROM own n WHERE n.watch_id = o.watch_id))
);
