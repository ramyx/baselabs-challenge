CREATE FUNCTION assert_ledger_transaction_balanced() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
    debits_cents BIGINT;
    credits_cents BIGINT;
BEGIN
    SELECT
        COALESCE(SUM(amount_cents) FILTER (WHERE direction = 'DR'), 0),
        COALESCE(SUM(amount_cents) FILTER (WHERE direction = 'CR'), 0)
    INTO debits_cents, credits_cents
    FROM ledger_entries
    WHERE transaction_id = NEW.transaction_id;

    IF debits_cents <> credits_cents THEN
        RAISE EXCEPTION
            'ledger transaction % is unbalanced: debits %, credits %',
            NEW.transaction_id, debits_cents, credits_cents
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
    AFTER INSERT ON ledger_entries
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION assert_ledger_transaction_balanced();


-- Append-only. Row triggers do not fire on TRUNCATE, which is deliberate:
-- integration tests reset between cases without disabling the invariant.

CREATE FUNCTION reject_mutation() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION
        '% is append-only: % is not allowed. Write a compensating row instead.',
        TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER policy_events_append_only
    BEFORE UPDATE OR DELETE ON policy_events
    FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TRIGGER ledger_transactions_append_only
    BEFORE UPDATE OR DELETE ON ledger_transactions
    FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TRIGGER ledger_entries_append_only
    BEFORE UPDATE OR DELETE ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION reject_mutation();


-- Indexes. The UNIQUE constraints in 001 already cover (policy_id, seq),
-- (source_type, source_id), (policy_id, external_payment_id) and the idempotency
-- keys; these are the per-policy read paths and the FIFO allocation scan.

CREATE INDEX endorsements_policy_idx ON endorsements (policy_id, effective_date);

CREATE INDEX billing_documents_open_idx
    ON billing_documents (policy_id, issued_at)
    WHERE status <> 'paid';

CREATE INDEX payments_policy_idx ON payments (policy_id, received_at);

CREATE INDEX payment_allocations_document_idx ON payment_allocations (billing_document_id);

CREATE INDEX ledger_transactions_policy_idx ON ledger_transactions (policy_id, occurred_at);

CREATE INDEX ledger_entries_transaction_idx ON ledger_entries (transaction_id);

CREATE INDEX rejected_events_policy_idx ON rejected_events (policy_id, created_at);
