-- 0016_read_stated: the condition and the title each read gave, kept with its observation (unit
-- P2-R2a). A listing's own condition and title are the ones it adopted (the reference price and the
-- verdict cache rest on them), so what a later read gave instead was not kept with its price.
-- Then guards against ids that would stop a table, and a repair of 0001's delivery_identity_fixed.
-- Hand-written in the conventions of 0001_initial.sql (its header); once released, this file never
-- changes.
--
-- As in 0002_phase1_state.sql and 0010 to 0015, a table that exists changes without a rebuild:
-- price_observation gains two nullable columns, added with ALTER TABLE … ADD COLUMN.

-- S§4.1 listing_title: the titles the observations of a listing name (stated_title_id, below), each
-- once per listing, so that a long history does not repeat them. Text from the store, to be shown
-- as data. The app trims it and cuts it to 500 UTF-16 units; here it is only never empty. An id is
-- from 1 to 2^53 - 1 for the reasons in 0015.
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
-- (packages/shared vocab.ts) by the app's types; here it is any text but an empty one, so a value
-- added later needs no rebuild. NULL: not recorded, which every row written before 0016 is.
-- `unknown`: the read gave none of the others, which says nothing of the page. It may state no
-- condition, one the readers do not grade (a bare "used", "damaged"), or one they do grade that
-- this read did not take, for whatever reason: a platform's API gives none, and the page is then
-- not fetched; and a page can state it in a place or a form its readers do not take it from. So an
-- `unknown` after a `new` does not show that the page changed.
-- stated_title_id is the title this read gave; NULL beside a condition: it gave none, or a blank
-- one.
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

-- Ids that stop a table. Only SQL written by hand can give one: the app gives no id to a row of the
-- tables below, and SQLite numbers it.
--
-- -1. A BEFORE INSERT trigger sees -1 where no id was given, so beside a row with the id -1 a
-- table's _no_replace trigger refuses every insert that gives no id, for as long as that row is
-- there. An AFTER trigger sees the row's own id, and refuses that row. (The tables of 0015 and
-- listing_title refuse it by a CHECK, which these six cannot gain without a rebuild.)
-- Not closed: ids below -1. event, restock_coverage and search_event still take one. While there is
-- room, SQLite numbers a row of these six one above the largest id, so when the largest is -2 the
-- next row would be -1, and every insert that gives no id is refused. The other three refuse a given
-- id below 1 (further down), but end the same way when their largest id was already -2 before 0016.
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

-- Too large. Past 2^53 JavaScript may read another number than the one stored, so an alert could
-- name another observation and a delivery's update miss its row. And where a CHECK bounds the id,
-- or AUTOINCREMENT keeps a counter (which an INSERT OR IGNORE moves even when the row is refused),
-- a row or a counter at the end leaves no id for an insert that gives none. So a given id is at
-- most 2^52, which leaves about as many after it.
-- A BEFORE trigger, which refuses before the counter moves. It lets the -1 pass that stands for no
-- id, so a table that went on after a larger id at level 15 goes on.
-- On price_observation, notification_event and delivery, with a lower bound of 1, since these are
-- what an alert rests on; and on listing_title and the chat's three tables, whose CHECK bounds the
-- id.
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

-- What this does not do. It repairs nothing: a table that refuses every insert without an id at
-- level 15 (beside a row with the id -1, or with its ids at their end) still does at level 16, and
-- this file is applied without saying so (docs/restore.md). Nor does it guard sqlite_sequence,
-- where AUTOINCREMENT's counters are: SQLite allows no trigger on that table.

-- 0001's trigger, on every UPDATE: UPDATE OF id does not fire for SET rowid = …, which moves the
-- id. With OR REPLACE, on a connection without recursive triggers (src/open.ts turns them on), that
-- would also delete the delivery that had the id, and with it any proof that its alert was accepted
-- (S§2.11).
DROP TRIGGER delivery_identity_fixed;
CREATE TRIGGER delivery_identity_fixed BEFORE UPDATE ON delivery
WHEN NEW.id IS NOT OLD.id OR NEW.profile_id IS NOT OLD.profile_id
  OR NEW.event_id IS NOT OLD.event_id OR NEW.channel_id IS NOT OLD.channel_id
BEGIN
  SELECT RAISE(ABORT, 'a delivery''s identity never changes (S§2.11)');
END;
