-- 0016_read_stated: what each read stated of its listing, kept with its observation (unit P2-R2a).
-- A listing's condition and title are the ones it adopted (the reference price and the verdict cache
-- rest on them), so a page that later says "for parts" left no trace beside the price it stated.
-- Then guards against ids that would stop a table, and a repair of 0001's delivery_identity_fixed.
-- Hand-written in the conventions of 0001_initial.sql (its header); once released, this file never
-- changes.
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

-- S§4.1 price_observation. stated_condition is the condition this read gave, a CONDITIONS value
-- (packages/shared vocab.ts), validated at the boundary as origin is (0012). `unknown` when the read
-- gave none of the others: the page stated no condition, or one the readers do not grade (a bare
-- "used", "damaged"), so `unknown` never says that the page stated nothing. NULL: not recorded, which
-- every row written before 0016 is.
-- stated_title_id is the title it gave; NULL beside a condition when it gave none.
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

-- Ids that stop a table. Only SQL written by hand can give one: the app lets SQLite number the rows.
--
-- -1: a BEFORE INSERT trigger sees -1 where no id was given, so once a row has the id -1, the table's
-- _no_replace trigger refuses every later insert, for good. An AFTER trigger sees the row's own id.
-- (The tables of 0015 and listing_title refuse it by a CHECK, which these cannot gain without a
-- rebuild.)
CREATE TRIGGER price_observation_id_not_minus_one AFTER INSERT ON price_observation
WHEN NEW.id = -1
BEGIN
  SELECT RAISE(ABORT, 'an id is never -1');
END;

CREATE TRIGGER notification_event_id_not_minus_one AFTER INSERT ON notification_event
WHEN NEW.id = -1
BEGIN
  SELECT RAISE(ABORT, 'an id is never -1');
END;

CREATE TRIGGER delivery_id_not_minus_one AFTER INSERT ON delivery
WHEN NEW.id = -1
BEGIN
  SELECT RAISE(ABORT, 'an id is never -1');
END;

CREATE TRIGGER event_id_not_minus_one AFTER INSERT ON event
WHEN NEW.id = -1
BEGIN
  SELECT RAISE(ABORT, 'an id is never -1');
END;

CREATE TRIGGER restock_coverage_id_not_minus_one AFTER INSERT ON restock_coverage
WHEN NEW.id = -1
BEGIN
  SELECT RAISE(ABORT, 'an id is never -1');
END;

CREATE TRIGGER search_event_id_not_minus_one AFTER INSERT ON search_event
WHEN NEW.id = -1
BEGIN
  SELECT RAISE(ABORT, 'an id is never -1');
END;

-- Too large: past 2^53 JavaScript may read another number than the one stored, so an alert could name
-- another observation and a delivery's update miss its row; and where a CHECK bounds the id, or
-- AUTOINCREMENT keeps a counter (which an INSERT OR IGNORE moves even when the row is refused), the
-- table takes no row again. So a given id is at most 2^52, which leaves about as many after it.
-- A BEFORE trigger, for the counter; and it sees only an id that was given, so the next id of a table
-- that already holds a large one is not refused, and such a database goes on as it did.
-- On the tables whose ids others name or an update finds a row by, and those with a bound of their own.
CREATE TRIGGER price_observation_id_in_range BEFORE INSERT ON price_observation
WHEN NEW.id <> -1 AND NEW.id NOT BETWEEN 1 AND 4503599627370496
BEGIN
  SELECT RAISE(ABORT, 'a given id is from 1 and at most 2^52');
END;

CREATE TRIGGER notification_event_id_in_range BEFORE INSERT ON notification_event
WHEN NEW.id <> -1 AND NEW.id NOT BETWEEN 1 AND 4503599627370496
BEGIN
  SELECT RAISE(ABORT, 'a given id is from 1 and at most 2^52');
END;

CREATE TRIGGER delivery_id_in_range BEFORE INSERT ON delivery
WHEN NEW.id <> -1 AND NEW.id NOT BETWEEN 1 AND 4503599627370496
BEGIN
  SELECT RAISE(ABORT, 'a given id is from 1 and at most 2^52');
END;

CREATE TRIGGER listing_title_id_in_range BEFORE INSERT ON listing_title
WHEN NEW.id > 4503599627370496
BEGIN
  SELECT RAISE(ABORT, 'a given id is at most 2^52');
END;

CREATE TRIGGER chat_conversation_id_in_range BEFORE INSERT ON chat_conversation
WHEN NEW.id > 4503599627370496
BEGIN
  SELECT RAISE(ABORT, 'a given id is at most 2^52');
END;

CREATE TRIGGER chat_message_id_in_range BEFORE INSERT ON chat_message
WHEN NEW.id > 4503599627370496
BEGIN
  SELECT RAISE(ABORT, 'a given id is at most 2^52');
END;

CREATE TRIGGER chat_proposal_id_in_range BEFORE INSERT ON chat_proposal
WHEN NEW.id > 4503599627370496
BEGIN
  SELECT RAISE(ABORT, 'a given id is at most 2^52');
END;

-- What this does not do: a database that already holds such a row, or whose counter in
-- sqlite_sequence is already at its end, or is edited there later, stays stopped; this file applies to
-- it and says nothing (docs/restore.md).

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
