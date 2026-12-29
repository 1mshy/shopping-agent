-- 0020_delivery_unanswered: an alert that is sent and never answered comes to an end (unit P2-S21b).
-- A receiver can take each message and not answer in time, or have its connection reset after it; the
-- app cannot tell that from a loss and sends again (at least once, S§2.11), which had no end. The
-- count makes one (S§5.11 "Retry policy"). Hand-written in the conventions of 0001_initial.sql (its
-- header); once released, this file never changes.
--
-- As in 0018 and 0019, nullable columns with no rebuild. No row is filled: the tries before 0020
-- were not told apart, so a pending delivery begins at none, and a failed one had been refused.

-- S§4.4 delivery: how many of `attempts` connected and got no answer. NULL is none. It only rises.
ALTER TABLE delivery ADD COLUMN unanswered INTEGER CHECK (unanswered BETWEEN 1 AND attempts);

-- When a message that waited for want of an answer was last made due at once, because its channel had
-- accepted another one. NULL is never. It bounds how often that is done.
ALTER TABLE delivery ADD COLUMN woken_at TEXT CHECK (
  woken_at IS NULL
  OR (strftime('%Y-%m-%dT%H:%M:%fZ', woken_at) IS woken_at AND unanswered IS NOT NULL)
);

-- Why a failed delivery ended, where that is not the channel's refusal: `unanswered`, sent the most
-- times the policy allows without an answer. The message may have arrived, and what the person reads
-- of it says so. NULL on every other row. It names a column before it.
ALTER TABLE delivery ADD COLUMN end_reason TEXT CHECK (
  end_reason IS NULL
  OR (end_reason = 'unanswered' AND state = 'failed' AND unanswered IS NOT NULL)
);
