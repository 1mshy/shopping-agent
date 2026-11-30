-- The variant a listing's reads select when neither its URL nor its options name one (S§5.2
-- "Variant coupling", the owner's rulings of 2026-11-29), and the variants its last read saw
-- (S§5.12).
-- variant_pin_json: {"by": "default" | "person", "key": "...", "selector": {...}, "label": "..."}:
-- the variant the first priced read took by default (the plain product), or the person's choice
-- for a listing made to follow another variant. Written once and sent as the selector of every
-- later read. Null: no pin (rows before 0008 among them).
ALTER TABLE listing ADD COLUMN variant_pin_json TEXT
  CHECK (variant_pin_json IS NULL OR (json_valid(variant_pin_json) AND json_type(variant_pin_json) = 'object'));
-- variants_seen_json: {"observedAt": "...", "chosen": key | null, "seen": [{"key", "label",
-- "selector"}]}, replaced by each read that saw several variants. Page text, never a price.
ALTER TABLE listing ADD COLUMN variants_seen_json TEXT
  CHECK (variants_seen_json IS NULL OR (json_valid(variants_seen_json) AND json_type(variants_seen_json) = 'object'));
