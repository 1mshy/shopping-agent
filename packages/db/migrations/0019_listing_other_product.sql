-- 0019_listing_other_product: a person can say that what a shop has at a listing's address now is
-- still their product, and take it back (unit P2-S18). The sweep refuses an answer that states another
-- product id than the listing's (0018; S§5.8 "Another product at the listing's address"), also where
-- the shop only made the same product again, and nothing kept the id it refused. Hand-written in the
-- conventions of 0001_initial.sql (its header); once released, this file never changes.
--
-- As in 0008, one nullable column that holds a JSON object, with no rebuild. No row is filled: a
-- listing refused before 0019 gets it with its next refused read.

-- S§4.1 listing: {"refused": {"id", "at"}, "taken": {"at", "before": {"id", "title", "sku",
-- "externalId", "condition", "variant", "identifiers", "variantsSeen"}}, "apart": {"from", "to"}},
-- each part only while it holds. `refused`: the product id the last read was refused for and that
-- read's time, removed by any other read. `taken`: a person's word in force, when they gave it (the
-- first, where they gave more than one) and what the listing was before. `apart`: once a word has
-- ended, taken back or by itself, the time the listing was read as the other product: nothing read
-- then speaks for it. NULL: none of them.
ALTER TABLE listing ADD COLUMN other_product_json TEXT
  CHECK (other_product_json IS NULL OR (json_valid(other_product_json) AND json_type(other_product_json) = 'object'));
