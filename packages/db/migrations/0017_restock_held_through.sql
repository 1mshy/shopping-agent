-- 0017_restock_held_through: what the restock rule passed over while a listing was held for its
-- condition (unit P2-C2, the fix round of PR 127's review). A watch by name sends no alert of a
-- listing that says it is not new (S§5.8 "Goods that are not new"); a return to stock kept back so is
-- not told once the hold ends. Working that out afterwards, from a title, a pin and a person's
-- verdict that can each change, told some of them weeks late, so the rule records it when it happens.
-- Hand-written in the conventions of 0001_initial.sql (its header); once released, this file never
-- changes.
--
-- As in 0014, one nullable column with no rebuild. No row is filled: before 0017 nothing was held,
-- so each return was told when it was read.

-- S§4.2 watch_listing: the newest observation of the listing that the watch's restock rule passed
-- over because the listing was held. A return to stock up to it counts as told, as one covered by
-- restock_coverage does (0003), whose bound is an observation id as well. It only rises. NULL on a
-- row nothing was ever held on. A bound to compare with, never followed to its row, which is kept
-- forever (0001), so it is no foreign key and needs no index.
ALTER TABLE watch_listing ADD COLUMN restock_held_through INTEGER CHECK (
  restock_held_through BETWEEN 1 AND 9007199254740991
);
