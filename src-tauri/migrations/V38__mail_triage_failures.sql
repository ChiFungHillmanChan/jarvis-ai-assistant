-- Paid attempts that did not sort a message (mail/triage.rs).
--
-- A message without a mail_triage row is picked again on every sorting run.
-- When a model answered but the message still could not be saved (a reply
-- that was not the JSON asked for, a summary step that failed after Jev
-- answered), every run paid for it again. Each such paid attempt is counted
-- here; after store::MAX_PAID_ATTEMPTS the message is no longer picked until
-- the user chooses "Try again", which deletes its row. Attempts that cost
-- nothing (no connection, a refusal, no credit) are not counted.
--
-- last_error is JARVIS's own short error text, never mail content. A
-- successful save deletes the row.
CREATE TABLE mail_triage_failures (
    message_id INTEGER PRIMARY KEY REFERENCES mail_messages(id) ON DELETE CASCADE,
    paid_attempts INTEGER NOT NULL,
    last_error TEXT,
    last_attempt_at TEXT NOT NULL
);
