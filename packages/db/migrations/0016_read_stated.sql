-- 0016_read_stated: what each read stated of its listing, kept with its observation (unit P2-R2a).
-- A listing's condition and title are the ones it adopted (the reference price and the verdict cache
-- rest on them), so a page that later says "for parts" left no trace beside the price it stated.
-- Then three repairs of triggers that let an id break a table. Hand-written in the conventions of
-- 0001_initial.sql (its header); once released, this file never changes.
--
-- As in 0002_phase1_state.sql and 0010 to 0015, the table that exists changes without a rebuild:
-- two nullable columns, added with ALTER TABLE … ADD COLUMN.

-- S§4.1 listing_title: every title the reads of a listing stated, once each, so that a history of
-- thousands of observations does not repeat it. Trimmed and cut to 500 characters by code, as
-- listing.title is; page text, shown as data. An id is from 1 to 2^53 - 1 for the reasons in 0015.
CREATE TABLE listing_title (
  id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 9007199254740991),
  listing_id INTEGER NOT NULL REFERENCES listing (id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK (title <> ''),
  UNIQUE (listing_id, title)
) STRICT;

CREATE TRIGGER listing_title_append_only BEFORE UPDATE ON listing_title
BEGIN
  SELECT RAISE(ABORT, 'listing_title is append-only (S§4.1)');
END;

CREATE TRIGGER listing_title_kept BEFORE DELETE ON listing_title
BEGIN
  SELECT RAISE(ABORT, 'a stated title is kept as its observations are (S§5.14)');
END;

-- Also on (listing_id, title): a REPLACE with a new id would delete the title it collides with.
CREATE TRIGGER listing_title_no_replace BEFORE INSERT ON listing_title
WHEN EXISTS (
  SELECT 1 FROM listing_title
  WHERE id = NEW.id OR (listing_id = NEW.listing_id AND title = NEW.title)
)
BEGIN
  SELECT RAISE(ABORT, 'listing_title is never replaced (S§4.1)');
END;

-- S§4.1 price_observation. stated_condition is the condition this read stated, a CONDITIONS value
-- (packages/shared vocab.ts), validated at the boundary as origin is (0012); `unknown` when the page
-- stated none. NULL: not recorded, which every row written before 0016 is.
-- stated_title_id is the title it stated; NULL beside a condition when the page stated none.
ALTER TABLE price_observation ADD COLUMN stated_condition TEXT CHECK (
  stated_condition IS NULL OR stated_condition <> ''
);
ALTER TABLE price_observation ADD COLUMN stated_title_id INTEGER
  REFERENCES listing_title (id) ON DELETE RESTRICT
  CONSTRAINT price_observation_stated CHECK (
    stated_title_id IS NULL OR stated_condition IS NOT NULL
  );

-- The foreign key's child index. Partial, so the rows from before 0016 take no room in it.
CREATE INDEX price_observation_stated_title_idx ON price_observation (stated_title_id)
WHERE stated_title_id IS NOT NULL;

-- The title is one of the observation's own listing (ADD COLUMN takes no two-column foreign key).
CREATE TRIGGER price_observation_title_of_listing BEFORE INSERT ON price_observation
WHEN NEW.stated_title_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM listing_title WHERE id = NEW.stated_title_id AND listing_id = NEW.listing_id
)
BEGIN
  SELECT RAISE(ABORT, 'an observation''s title is one of its own listing (S§4.1)');
END;

-- price_observation's id has no CHECK, and one cannot be added without a rebuild. A row with the id
-- -1 would make price_observation_no_replace refuse every later insert, for good (0015's header). An
-- AFTER trigger, because a BEFORE one sees -1 whenever no id was given.
CREATE TRIGGER price_observation_id_in_range AFTER INSERT ON price_observation
WHEN NEW.id NOT BETWEEN 1 AND 9007199254740991
BEGIN
  SELECT RAISE(ABORT, 'an observation''s id is from 1 to 2^53 - 1 (S§4.1)');
END;

-- The CHECK on these two ids refuses a larger one, but an INSERT OR IGNORE that it refuses still
-- moves AUTOINCREMENT's counter there, after which the table takes no row again. A BEFORE trigger
-- refuses it before the counter is touched.
CREATE TRIGGER chat_conversation_id_in_range BEFORE INSERT ON chat_conversation
WHEN NEW.id > 9007199254740991
BEGIN
  SELECT RAISE(ABORT, 'a conversation''s id is at most 2^53 - 1 (S§5.7)');
END;

CREATE TRIGGER chat_proposal_id_in_range BEFORE INSERT ON chat_proposal
WHEN NEW.id > 9007199254740991
BEGIN
  SELECT RAISE(ABORT, 'a chat proposal''s id is at most 2^53 - 1 (S§5.7)');
END;

-- 0001's trigger, on every UPDATE: UPDATE OF id does not fire for SET rowid = …, which moves the id.
-- With OR REPLACE, and no recursive triggers on the connection (src/open.ts sets them), that would
-- also delete the delivery that had the id, with the proof that its alert was accepted (S§2.11).
DROP TRIGGER delivery_identity_fixed;
CREATE TRIGGER delivery_identity_fixed BEFORE UPDATE ON delivery
WHEN NEW.id IS NOT OLD.id OR NEW.profile_id IS NOT OLD.profile_id
  OR NEW.event_id IS NOT OLD.event_id OR NEW.channel_id IS NOT OLD.channel_id
BEGIN
  SELECT RAISE(ABORT, 'a delivery''s identity never changes (S§2.11)');
END;
