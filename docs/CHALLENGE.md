# The assessment brief

Faithful transcription of the Base Labs *Fullstack Engineer (Backend-Heavy) Take Home
Assessment* PDF, so that the requirements are available in the repo without the
original file. Where a requirement was ambiguous and we made a call, it is marked
**→ our reading** — the interpretation itself is justified in [DESIGN.md](./DESIGN.md).

---

## Context

Build a focused slice of a homeowners-insurance **Policy Administration System (PAS)**.

An active policy has an annual premium. A mid-term endorsement changes that premium.
The system must calculate the prorated premium delta, create a billing adjustment,
accept received payment data, post balanced ledger entries, and preserve an
append-only tamper-evident policy history.

Real systems are messy:

- Endorsement requests may be retried or submitted with conflicting data.
- Payment data may be sent more than once by an upstream source.
- Money and proration must be deterministic to the cent.
- Policy events and ledger entries must remain append-only and auditable.
- Invalid operations must fail without leaving partial writes.
- Operators need a clear explanation of current policy state, balances, and
  history-verification status.

**Timebox: 6 hours.** "Do not overbuild. A focused TypeScript application with a clean
REST API, direct SQL, focused tests, and a very light UI is better than an unfinished
complex system."

**AI tools are allowed** — but the candidate is responsible for the submission, will
be asked to explain the code, defend decisions, and make a small change live during
the interview. AI usage must be documented, along with what was verified manually.

---

## Evaluation criteria

| Area | What they look for |
|---|---|
| Backend and SQL foundations | A clear TypeScript service and raw SQL schema without an ORM |
| API and systems judgment | Endpoints, transaction boundaries, idempotency rules, failure handling |
| Financial correctness | Proration, balances, and double-entry effects that are deterministic, traceable, safe |
| Fullstack practicality | A minimal UI that consumes the API and makes the workflow understandable |
| Communication and ownership | Founders and operators can understand system behaviour, scope, and decisions |

---

## Required core API

| # | Endpoint / task | Requirement |
|---|---|---|
| 1 | Data model | Raw SQL migrations for policies, policy events, billing documents, payments, ledger transactions, ledger entries |
| 2 | `POST /api/policies/:policyId/endorsements` | Accept JSON, validate status and dates, calculate the prorated premium delta, create **one** billing document and **one** policy event. Idempotent. |
| 3 | `POST /api/policies/:policyId/payments` | Record received payment data. Accept normalized JSON, validate, persist, reject wrong currency, return the original result on duplicate delivery. |
| 4 | `GET /api/policies/:policyId` | Current policy state, billing documents, payments, open balance, readable summary |
| 5 | `GET /api/policies/:policyId/ledger` | Ledger transactions / entries, or a clear summary proving the records are balanced |
| 6 | `GET /api/policies/:policyId/history/verify` | Verify the append-only chain using `previous_hash` and `event_hash`; return the result |

### Payment clarification (emphasised twice in the brief)

The payment **has already been processed by another system**. The job is only to build
an internal endpoint that receives payment data as JSON, validates it, stores it, and
applies the corresponding accounting effects.

**No Stripe, PayPal, bank, payment gateway, or provider webhook.** No capture,
authorization, charge, refund, or settlement. This is **data ingestion through the
API**.

"Working API" means: runs locally, accepts the provided JSON, validates it, persists
the data, enforces the rules, and returns appropriate JSON responses.

---

## Implementation requirements

| Area | Requirement |
|---|---|
| Transactions and balance | Every financial mutation creates balanced debit and credit effects **inside one database transaction**. No partial writes. |
| Idempotency | Same key + same payload → original result, no duplicate effects. Same key + different payload → fail clearly. |
| Policy history | Policy events append-only and hash-chained using a canonical payload, `previous_hash`, `event_hash` |
| Money rules | Integer cents. No floating-point values in financial logic. |
| Tests | Focused automated tests for proration, duplicate delivery, wrong-currency failure, balanced ledger writes, history verification |
| README | How to run, API design, SQL schema, business rules, where AI was used, what would improve with more time |

---

## Minimal frontend requirement

Required, but not judged on polish. It should help an operator or reviewer understand
the backend workflow.

| Piece | Requirement |
|---|---|
| Policy state view | Policy ID, status, current annual premium, currency, term dates, open balance, history-verification status |
| Timeline / summary | Basic timeline or list of policy events, billing documents, payments, ledger summary |
| Apply Endorsement form | Submit JSON-equivalent inputs to the endorsement endpoint; render the response or validation errors |
| Record Received Payment form | Submit payment metadata. **No credit-card numbers or bank credentials.** |
| Basic states | Loading, success, validation-error, server-error |

---

## Required output fields

- Policy ID and policy status
- Current annual premium in integer cents
- Applied endorsement ID or IDs
- Billing document ID, type, amount, status
- Recorded payment ID or IDs and idempotency result
- Open balance
- Ledger transaction ID or IDs and balanced status
- Policy-history verification result
- Plain-English explanation and suggested next action

---

## Sample data

To be created in the project (or seeded as equivalent records). Ours live in
`fixtures/`.

### `policy.json`

```json
{
  "policy_id": "POL-1001",
  "homeowner_id": "HOME-204",
  "status": "active",
  "term_start": "2026-01-01",
  "term_end": "2027-01-01",
  "annual_premium_cents": 120000,
  "currency": "USD"
}
```

### `events.json`

The brief splits this across two pages ("events.json" and "events.json (continued)").
**→ our reading:** it is one stream of five deliveries — the endorsement arrives
twice, `PAY-9001` arrives twice, `PAY-9002` once.

```json
[
  {
    "type": "endorsement.requested",
    "idempotency_key": "END-2001",
    "policy_id": "POL-1001",
    "effective_date": "2026-07-01",
    "new_annual_premium_cents": 144000,
    "reason": "Water-shutoff discount removed"
  },
  {
    "type": "endorsement.requested",
    "idempotency_key": "END-2001",
    "policy_id": "POL-1001",
    "effective_date": "2026-07-01",
    "new_annual_premium_cents": 144000,
    "reason": "Water-shutoff discount removed"
  },
  {
    "type": "payment.received",
    "idempotency_key": "PAY-9001",
    "policy_id": "POL-1001",
    "external_payment_id": "PAY-9001",
    "amount_cents": 12099,
    "currency": "USD",
    "received_at": "2026-07-03T18:30:00Z"
  },
  {
    "type": "payment.received",
    "idempotency_key": "PAY-9001",
    "policy_id": "POL-1001",
    "external_payment_id": "PAY-9001",
    "amount_cents": 12099,
    "currency": "USD",
    "received_at": "2026-07-03T18:30:00Z"
  },
  {
    "type": "payment.received",
    "idempotency_key": "PAY-9002",
    "policy_id": "POL-1001",
    "external_payment_id": "PAY-9002",
    "amount_cents": 5000,
    "currency": "EUR",
    "received_at": "2026-07-04T10:00:00Z"
  }
]
```

### `business-rules.txt`

```
- Store money as integer cents.
- term_days = term_end - term_start.
- remaining_days = term_end - effective_date.
- delta_cents = round_half_away_from_0(
    (new_annual_premium_cents - old_annual_premium_cents)
    * remaining_days / term_days
  ).
- Positive premium delta: DR Premium Receivable / CR Written Premium.
- Payment received: DR Cash / CR Premium Receivable.
- Same idempotency key + same payload: return original result with no new effects.
- Same idempotency key + different payload: fail.
- Wrong-currency payment: fail atomically.
- Each policy-event hash includes canonical payload and previous_hash.
```

---

## Expected output

"Your solution does not need to match this exact structure, but it should produce
equivalent information."

```json
{
  "policy_id": "POL-1001",
  "status": "active",
  "annual_premium_cents": 144000,
  "endorsements": [
    {
      "id": "END-2001",
      "billing_document": {
        "id": "BILL-3001",
        "type": "endorsement_adjustment",
        "amount_cents": 12099,
        "status": "paid"
      },
      "idempotency_result": "duplicate ignored"
    }
  ],
  "payments": [
    {
      "external_payment_id": "PAY-9001",
      "amount_cents": 12099,
      "status": "applied",
      "idempotency_result": "duplicate ignored"
    }
  ],
  "open_balance_cents": 0,
  "ledger": {
    "balanced": true,
    "transactions": [
      { "source": "END-2001", "debits_cents": 12099, "credits_cents": 12099 },
      { "source": "PAY-9001", "debits_cents": 12099, "credits_cents": 12099 }
    ]
  },
  "history": { "valid": true, "event_count": 2 },
  "rejected_events": [
    { "id": "PAY-9002", "reason": "currency mismatch" }
  ],
  "suggested_action": "No action required"
}
```

Note that `12099` is the prorated delta the sample data must *produce*. The brief
warns separately: "do not hardcode only the expected answers without implementing the
business logic."

**→ our reading of `history.event_count: 2`:** the sample counts only the endorsement
and the payment. We also emit a `policy.created` genesis event at `seq = 1`, so our
count is 3. The chain needs a root, and the policy's creation is a policy event by
any reasonable definition.

---

## Hard constraints

- Do not spend more than **6 hours**.
- **TypeScript is required** for the core application.
- **Use SQL directly. Do not use an ORM.**
- Store and calculate money in **integer cents**. No floating-point for money.
- Do not hardcode expected answers without implementing the business logic.
- Every financial mutation must be atomic, idempotent, and balanced.
- Ledger and policy-event history must be **append-only**. Corrections are new
  entries, not edits.
- AI tools are allowed, but all submitted code must be understood, verified, and
  modifiable by the candidate.
- If using an LLM API: safe setup instructions, **no committed secrets**.
- Correctness, structure, ownership, and explainability over visual polish.
- The live interview includes running the project, explaining choices, and making a
  small change on the spot.
- **Include a brief note on how you would monitor and recover this service while
  on-call.**

---

## Out of scope

- Stripe, PayPal, bank, payment-gateway, or provider-webhook integration
- Card numbers, bank credentials, payment intents, authorization, capture,
  settlement, refunds
- Production deployment
- A polished design system or advanced frontend experience
- A full authentication / authorization system beyond simple local assumptions
- The entire PAS — only the workflow defined above

---

## Submission

- Code in a GitHub repository
- A **5–10 minute** video walkthrough (Loom, Jam, or similar)
- Both links to the recruiter

The video must cover:

1. What was built and how to run it
2. SQL schema, invariants, transaction boundaries
3. The proration and rounding rule
4. How duplicate endorsements and duplicate payment ingestion are handled
5. How the double-entry ledger is kept balanced
6. How the minimal frontend uses the API
7. One rejected or failure-path example
8. AI tool usage and what would improve with more time
