-- 0018_listing_platform_product_id: which product of the platform's a listing is (unit P2-S11). A
-- shop can give a product's address to another product, or redirect it to one; only the platform's
-- own product id tells the two apart beyond doubt, and nothing kept it (S§5.8 "Another product at the
-- listing's address"). Hand-written in the conventions of 0001_initial.sql (its header); once
-- released, this file never changes.
--
-- As in 0017, one nullable column with no rebuild. No row is filled: `external_id` is a variant's id
-- on Shopify and a variation's on WooCommerce, and may have come from a page, so no row that exists
-- states a product id. While the column is NULL nothing is judged by it and every read is taken as it
-- was before 0018; a live listing gets it with its next own answer.

-- S§4.1 listing: the platform's own id of the listing's product, as its product endpoint states it
-- (Shopify's product id, a WooCommerce product's post id, a Magento product's entity id), written by
-- the sweep from an answer at the listing's own address that is known to be the listing's. NULL where
-- there has been none: a store on no such platform, a listing first answered from another address, a
-- row from before 0018 until its next own answer. It is the shop's id, not one of this database's,
-- and is read with its row, so it is no foreign key and needs no index.
ALTER TABLE listing ADD COLUMN platform_product_id TEXT CHECK (
  length(platform_product_id) BETWEEN 1 AND 64
);
