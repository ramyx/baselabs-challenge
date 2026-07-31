-- Conventions: money is BIGINT cents; coverage dates DATE, system timestamps
-- TIMESTAMPTZ; minted ids are TEXT with a readable prefix from a sequence; every FK
-- is ON DELETE RESTRICT; constraint names carry the table, because UNIQUE builds an
-- index and index names are unique per schema.

CREATE SEQUENCE endorsement_id_seq AS BIGINT START WITH 2001;
CREATE SEQUENCE billing_document_id_seq AS BIGINT START WITH 3001;
CREATE SEQUENCE ledger_transaction_id_seq AS BIGINT START WITH 5001;


CREATE TABLE policies (
    policy_id TEXT PRIMARY KEY,
    homeowner_id TEXT NOT NULL,
    status TEXT NOT NULL,
    term_start DATE NOT NULL,
    term_end DATE NOT NULL,
    annual_premium_cents BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT check_policies_status CHECK (status IN ('active', 'cancelled', 'expired')),
    CONSTRAINT check_policies_term_dates CHECK (term_end > term_start),
    CONSTRAINT check_policies_premium_signed CHECK (annual_premium_cents >= 0),
    CONSTRAINT check_policies_currency_format CHECK (currency ~ '^[A-Z]{3}$')
);


CREATE TABLE policy_events (
    policy_id TEXT NOT NULL REFERENCES policies(policy_id) ON DELETE RESTRICT,
    seq INT NOT NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    prev_hash TEXT,
    event_hash TEXT NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    PRIMARY KEY (policy_id, seq),
    CONSTRAINT unique_policy_events_event_hash UNIQUE (event_hash),

    CONSTRAINT check_policy_events_first_hash CHECK (
        (seq = 1 AND prev_hash IS NULL) OR
        (seq > 1 AND prev_hash IS NOT NULL)
    ),
    CONSTRAINT check_policy_events_type CHECK (event_type IN (
        'policy.created',
        'endorsement.applied',
        'payment.recorded'
    )),
    CONSTRAINT check_policy_events_payload_object CHECK (jsonb_typeof(payload) = 'object')
);


CREATE TABLE endorsements (
    endorsement_id TEXT PRIMARY KEY DEFAULT ('END-' || nextval('endorsement_id_seq')),
    policy_id TEXT NOT NULL REFERENCES policies(policy_id) ON DELETE RESTRICT,
    old_premium_cents BIGINT NOT NULL,
    new_premium_cents BIGINT NOT NULL,
    -- The only money column that may be negative: a premium decrease.
    delta_cents BIGINT NOT NULL,
    effective_date DATE NOT NULL,
    reason TEXT,
    idempotency_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT check_endorsements_premiums_signed
        CHECK (old_premium_cents >= 0 AND new_premium_cents >= 0),
    CONSTRAINT unique_endorsements_idempotency_key UNIQUE (idempotency_key)
);


CREATE TABLE billing_documents (
    billing_document_id TEXT PRIMARY KEY DEFAULT ('BILL-' || nextval('billing_document_id_seq')),
    policy_id TEXT NOT NULL REFERENCES policies(policy_id) ON DELETE RESTRICT,
    endorsement_id TEXT NOT NULL REFERENCES endorsements(endorsement_id) ON DELETE RESTRICT,
    doc_type TEXT NOT NULL,
    amount_cents BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT check_billing_documents_type
        CHECK (doc_type IN ('endorsement_adjustment', 'credit_memo')),
    CONSTRAINT check_billing_documents_status
        CHECK (status IN ('open', 'partially_paid', 'paid')),
    CONSTRAINT check_billing_documents_amount_positive CHECK (amount_cents > 0),
    CONSTRAINT check_billing_documents_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
    -- The brief: exactly one billing document per endorsement.
    CONSTRAINT unique_billing_documents_endorsement UNIQUE (endorsement_id)
);


CREATE TABLE payments (
    -- Surrogate key: the payment's business identity is external_payment_id, owned
    -- upstream.
    payment_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    policy_id TEXT NOT NULL REFERENCES policies(policy_id) ON DELETE RESTRICT,
    external_payment_id TEXT NOT NULL,
    amount_cents BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    received_at TIMESTAMPTZ NOT NULL,
    idempotency_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT check_payments_amount_positive CHECK (amount_cents > 0),
    CONSTRAINT check_payments_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
    -- Catches duplicate delivery even when the idempotency key is missing or new.
    CONSTRAINT unique_payments_external_id UNIQUE (policy_id, external_payment_id),
    CONSTRAINT unique_payments_idempotency_key UNIQUE (idempotency_key)
);


CREATE TABLE payment_allocations (
    allocation_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    payment_id BIGINT NOT NULL REFERENCES payments(payment_id) ON DELETE RESTRICT,
    billing_document_id TEXT NOT NULL REFERENCES billing_documents(billing_document_id) ON DELETE RESTRICT,
    amount_cents BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT check_payment_allocations_amount_positive CHECK (amount_cents > 0),
    CONSTRAINT unique_payment_allocations_pair UNIQUE (payment_id, billing_document_id)
);


CREATE TABLE ledger_transactions (
    transaction_id TEXT PRIMARY KEY DEFAULT ('TXN-' || nextval('ledger_transaction_id_seq')),
    policy_id TEXT NOT NULL REFERENCES policies(policy_id) ON DELETE RESTRICT,
    source_type TEXT NOT NULL,
    -- The business event behind the journal entry: 'END-2001', 'PAY-9001'.
    source_id TEXT NOT NULL,
    description TEXT NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT check_ledger_transactions_source_type
        CHECK (source_type IN ('endorsement', 'payment')),
    -- At most one journal entry per business event.
    CONSTRAINT unique_ledger_transactions_source UNIQUE (source_type, source_id)
);


CREATE TABLE ledger_entries (
    entry_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transaction_id TEXT NOT NULL REFERENCES ledger_transactions(transaction_id) ON DELETE RESTRICT,
    account TEXT NOT NULL,
    direction TEXT NOT NULL,
    -- Always positive; the sign is carried by direction, so "balanced" means
    -- DR total = CR total rather than "sums to zero".
    amount_cents BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT check_ledger_entries_account
        CHECK (account IN ('cash', 'premium_receivable', 'written_premium')),
    CONSTRAINT check_ledger_entries_direction CHECK (direction IN ('DR', 'CR')),
    CONSTRAINT check_ledger_entries_amount_positive CHECK (amount_cents > 0)
);


CREATE TABLE idempotency_keys (
    scope TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response_json JSONB,
    status TEXT NOT NULL DEFAULT 'in_progress',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,

    -- The uniqueness constraint is the idempotency mechanism: the claim is
    -- INSERT ... ON CONFLICT DO NOTHING, never read-then-insert.
    PRIMARY KEY (scope, idempotency_key),

    CONSTRAINT check_idempotency_keys_scope CHECK (scope IN ('endorsement', 'payment')),
    CONSTRAINT check_idempotency_keys_status CHECK (status IN ('in_progress', 'completed')),
    CONSTRAINT check_idempotency_keys_completed_has_response CHECK (
        status <> 'completed' OR (response_json IS NOT NULL AND completed_at IS NOT NULL)
    )
);


CREATE TABLE rejected_events (
    rejected_event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- No FK: a rejection must be recordable for a policy_id that does not exist.
    policy_id TEXT,
    event_type TEXT NOT NULL,
    external_id TEXT,
    reason TEXT NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
