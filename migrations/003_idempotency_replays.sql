-- The GET view has to report whether a record arrived more than once, and the fact
-- that a key exists does not say how many deliveries it absorbed. Counting replays
-- is the cheapest way to keep that answer honest.
--
-- idempotency_keys is not append-only: it is current-state bookkeeping, not ledger.

ALTER TABLE idempotency_keys
    ADD COLUMN replay_count INTEGER NOT NULL DEFAULT 0;
