-- 0015_chat: what a chat stores (unit P2-8b1): its conversations, what was said in them, the watch
-- changes the assistant proposed and what became of each, and whose words a search's input is.
-- Hand-written in the conventions of 0001_initial.sql (its header); once released, this file never changes.
--
-- As in 0002_phase1_state.sql and 0010 to 0014, a table that exists changes without a rebuild: one
-- column, added with ALTER TABLE … ADD COLUMN. Unlike the columns added before it, it is NOT NULL
-- and so has a default, the only one in this schema: the default is true of every row it is added
-- to (no search before 0015 was a chat's).
-- ON DELETE CASCADE only for a part of its parent (what a conversation holds); RESTRICT otherwise.
-- SQLite's json_valid() and length() stop at a NUL character, where JSON.parse throws, so no JSON or
-- message text here may hold one. (An escaped one, \u0000, is plain JSON and is allowed.)
-- A trigger that guards an id is on every UPDATE: UPDATE OF id does not fire for SET rowid = ….
-- An id is from 1 to 2^53 - 1: JavaScript cannot read a larger one, an AUTOINCREMENT table takes no
-- row after the largest integer, and a BEFORE INSERT trigger sees -1 where no id was given, so a row
-- that had the id -1 would make a no_replace trigger refuse every later insert.

-- S§4.2 chat_conversation. It belongs to one profile, and the person may delete it, which takes its
-- messages and proposals with it. AUTOINCREMENT, here and on chat_proposal: an id is never used
-- again, so a card left open on a deleted conversation can never name, and confirm, a later one's
-- proposal.
CREATE TABLE chat_conversation (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id BETWEEN 1 AND 9007199254740991),
  profile_id INTEGER NOT NULL REFERENCES profile (id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  UNIQUE (id, profile_id)
) STRICT;

-- A REPLACE would delete the conversation it collides with, and everything in it.
CREATE TRIGGER chat_conversation_no_replace BEFORE INSERT ON chat_conversation
WHEN EXISTS (SELECT 1 FROM chat_conversation WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'a conversation is never replaced (S§5.7)');
END;

-- An UPDATE OR REPLACE of the id would do the same to the conversation that has it.
CREATE TRIGGER chat_conversation_fixed BEFORE UPDATE ON chat_conversation
WHEN NEW.id IS NOT OLD.id OR NEW.profile_id IS NOT OLD.profile_id
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'a conversation never changes (S§5.7)');
END;

-- A watch change that is being made is not left without the row that says how it ended.
CREATE TRIGGER chat_conversation_kept BEFORE DELETE ON chat_conversation
WHEN EXISTS (
  SELECT 1 FROM chat_proposal WHERE conversation_id = OLD.id AND state = 'applying'
)
BEGIN
  SELECT RAISE(ABORT, 'a conversation is kept while a proposal of it is being applied (S§5.7)');
END;

-- S§4.2 chat_message: what was said, never what a tool returned (tool calls and results are the
-- run's steps). seq starts at 1 and rises by 1 per conversation. A user text is what the person
-- typed; an assistant text is what a run answered, with refs_json: the ids of the searches and
-- proposals it refers to ({"searchRunIds": […], "proposalIds": […]}, written by code), by which a
-- screen reads fresh rows. run_id is null for a user text, and for an assistant text whose run
-- could not be stored (S§4.4). Lengths are in characters (code points).
CREATE TABLE chat_message (
  id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 9007199254740991),
  profile_id INTEGER NOT NULL REFERENCES profile (id) ON DELETE RESTRICT,
  conversation_id INTEGER NOT NULL,
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  author TEXT NOT NULL CHECK (author IN ('user', 'assistant')),
  text TEXT NOT NULL CHECK (instr(text, char(0)) = 0),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  run_id INTEGER,
  refs_json TEXT CHECK (
    refs_json IS NULL OR (
      json_valid(refs_json) AND json_type(refs_json) = 'object' AND instr(refs_json, char(0)) = 0
    )
  ),
  -- A conversation's messages, in order.
  UNIQUE (conversation_id, seq),
  FOREIGN KEY (conversation_id, profile_id) REFERENCES chat_conversation (id, profile_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id, profile_id) REFERENCES run (id, profile_id) ON DELETE RESTRICT,
  CONSTRAINT chat_message_author CHECK (
    CASE author WHEN 'user' THEN run_id IS NULL AND refs_json IS NULL ELSE refs_json IS NOT NULL END
  ),
  CONSTRAINT chat_message_text CHECK (
    CASE author WHEN 'user' THEN length(text) BETWEEN 1 AND 8000 ELSE length(text) <= 16384 END
  )
) STRICT;

CREATE INDEX chat_message_run_idx ON chat_message (run_id);

CREATE TRIGGER chat_message_append_only BEFORE UPDATE ON chat_message
BEGIN
  SELECT RAISE(ABORT, 'chat_message is append-only (S§5.7)');
END;

-- The cascade from a deleted conversation deletes after its row is gone, so it passes.
CREATE TRIGGER chat_message_kept BEFORE DELETE ON chat_message
WHEN EXISTS (SELECT 1 FROM chat_conversation WHERE id = OLD.conversation_id)
BEGIN
  SELECT RAISE(ABORT, 'a chat message is kept while its conversation exists (S§5.7)');
END;

CREATE TRIGGER chat_message_no_replace BEFORE INSERT ON chat_message
WHEN EXISTS (SELECT 1 FROM chat_message WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'chat_message is never replaced (S§5.7)');
END;

-- Also what refuses a REPLACE of a sequence number the conversation has.
CREATE TRIGGER chat_message_in_sequence BEFORE INSERT ON chat_message
WHEN NEW.seq IS NOT (
  SELECT coalesce(max(seq), 0) + 1 FROM chat_message WHERE conversation_id = NEW.conversation_id
)
BEGIN
  SELECT RAISE(ABORT, 'chat messages are numbered from 1 without a gap (S§5.7)');
END;

-- S§4.2 chat_proposal: a watch change the assistant proposed, which only the person's confirmation
-- applies, once. proposal_json is a WatchProposal (apps/server chat/proposals.ts), validated when it
-- is read. run_id is the run that made it, null when that run's row was not stored yet.
-- States: pending → applying (a confirmation claimed it, claimed_at) → applied or refused (with its
-- outcome); pending → dismissed; pending → expired (past expires_at, or no longer readable);
-- applying → interrupted (the confirmation never said how it ended: the change may or may not have
-- been made). decided_at is when it reached a state it never leaves.
CREATE TABLE chat_proposal (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id BETWEEN 1 AND 9007199254740991),
  profile_id INTEGER NOT NULL REFERENCES profile (id) ON DELETE RESTRICT,
  conversation_id INTEGER NOT NULL,
  run_id INTEGER,
  proposal_json TEXT NOT NULL CHECK (
    json_valid(proposal_json) AND json_type(proposal_json) = 'object'
    AND instr(proposal_json, char(0)) = 0
  ),
  state TEXT NOT NULL CHECK (
    state IN ('pending', 'applying', 'applied', 'refused', 'dismissed', 'expired', 'interrupted')
  ),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  expires_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at),
  claimed_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', claimed_at) IS claimed_at),
  decided_at TEXT CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', decided_at) IS decided_at),
  -- When applied, {"watchId": …, "created": …, "targetPriceStored": …}: created is false for an
  -- update, and for a listing that was already watched (that watch was left as it was). When
  -- refused, {"refusalCode": …}.
  outcome_json TEXT CHECK (
    outcome_json IS NULL OR (
      json_valid(outcome_json) AND json_type(outcome_json) = 'object'
      AND instr(outcome_json, char(0)) = 0
    )
  ),
  FOREIGN KEY (conversation_id, profile_id) REFERENCES chat_conversation (id, profile_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id, profile_id) REFERENCES run (id, profile_id) ON DELETE RESTRICT,
  CONSTRAINT chat_proposal_times CHECK (
    expires_at > created_at
    AND (claimed_at IS NULL OR claimed_at BETWEEN created_at AND expires_at)
    AND (decided_at IS NULL OR decided_at >= coalesce(claimed_at, created_at))
  ),
  CONSTRAINT chat_proposal_state CHECK (
    (claimed_at IS NOT NULL) = (state IN ('applying', 'applied', 'refused', 'interrupted'))
    AND (decided_at IS NOT NULL) = (state NOT IN ('pending', 'applying'))
    AND (outcome_json IS NOT NULL) = (state IN ('applied', 'refused'))
  )
) STRICT;

-- A profile's proposals that wait for the person (the cap on them).
CREATE INDEX chat_proposal_pending_idx ON chat_proposal (profile_id, expires_at)
WHERE state = 'pending';
CREATE INDEX chat_proposal_conversation_idx ON chat_proposal (conversation_id);
CREATE INDEX chat_proposal_run_idx ON chat_proposal (run_id);

CREATE TRIGGER chat_proposal_starts_pending BEFORE INSERT ON chat_proposal
WHEN NEW.state <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'a chat proposal starts pending (S§5.7)');
END;

CREATE TRIGGER chat_proposal_no_replace BEFORE INSERT ON chat_proposal
WHEN EXISTS (SELECT 1 FROM chat_proposal WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'a chat proposal is never replaced (S§5.7)');
END;

CREATE TRIGGER chat_proposal_kept BEFORE DELETE ON chat_proposal
WHEN EXISTS (SELECT 1 FROM chat_conversation WHERE id = OLD.conversation_id)
BEGIN
  SELECT RAISE(ABORT, 'a chat proposal is kept while its conversation exists (S§5.7)');
END;

-- What the person confirms is what was proposed; when they did is set once, by the claim.
CREATE TRIGGER chat_proposal_fixed BEFORE UPDATE ON chat_proposal
WHEN NEW.id IS NOT OLD.id OR NEW.profile_id IS NOT OLD.profile_id
  OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.run_id IS NOT OLD.run_id
  OR NEW.proposal_json IS NOT OLD.proposal_json OR NEW.created_at IS NOT OLD.created_at
  OR NEW.expires_at IS NOT OLD.expires_at
  OR (OLD.claimed_at IS NOT NULL AND NEW.claimed_at IS NOT OLD.claimed_at)
BEGIN
  SELECT RAISE(ABORT, 'what a chat proposal holds never changes (S§5.7)');
END;

-- Every update is one of these moves, so a proposal is claimed at most once and a decided one stays.
CREATE TRIGGER chat_proposal_transition BEFORE UPDATE ON chat_proposal
WHEN NOT (
  (OLD.state = 'pending' AND NEW.state IN ('applying', 'dismissed', 'expired'))
  OR (OLD.state = 'applying' AND NEW.state IN ('applied', 'refused', 'interrupted'))
)
BEGIN
  SELECT RAISE(ABORT, 'a chat proposal moves only along its states (S§5.7)');
END;

-- S§4.2 search_run: whose words `input` is, the person's (`user`) or a chat's assistant's (`chat`).
-- A refine keeps the `input` of the search it refines and so its origin, whoever asked for it. The
-- value is a SEARCH_ORIGINS value (packages/shared vocab.ts), validated at the boundary as an
-- observation's origin is (0012), so a new one needs no rebuild; the CHECK only refuses an empty
-- string.
ALTER TABLE search_run ADD COLUMN origin TEXT NOT NULL DEFAULT 'user' CHECK (origin <> '');
