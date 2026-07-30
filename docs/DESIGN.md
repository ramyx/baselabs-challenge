# Design — Policy Administration System (focused slice)

Design document for the Base Labs Fullstack (Backend-Heavy) take-home. It records
**what** is being built and **why** each decision was made. The implementation plan
(order of work, time budget, checkpoints) lives in [PLAN.md](./PLAN.md).

Scope: an active homeowners policy receives a mid-term endorsement that changes the
annual premium. The system prorates the delta, issues a billing document, ingests
already-processed payment data, posts balanced double-entry ledger effects, and keeps
an append-only hash-chained policy history.

---

## 1. Architecture

Single Next.js (App Router) application. The REST API lives in route handlers; all
business logic lives outside of Next so it can be tested without HTTP or a running
server.

```
app/
  api/policies/[policyId]/endorsements/route.ts   HTTP shell: parse, validate, map errors
  api/policies/[policyId]/payments/route.ts
  api/policies/[policyId]/route.ts
  api/policies/[policyId]/ledger/route.ts
  api/policies/[policyId]/history/verify/route.ts
  (ui)/policies/[policyId]/page.tsx               minimal operator UI

src/
  domain/        money, proration, hash chain, chart of accounts — pure, no I/O
  application/   applyEndorsement, recordPayment, getPolicyView, verifyHistory
  infra/db/      pool, withTransaction, repositories (raw SQL only)
  infra/         idempotency helper

migrations/      001_init.sql, 002_constraints.sql
scripts/         migrate.ts, seed.ts
fixtures/        policy.json, events.json, business-rules.txt
```

**Layer rules**

| Layer | May depend on | Must never |
|---|---|---|
| `domain/` | nothing | import `pg`, `next`, or read the clock |
| `application/` | `domain/`, repository interfaces | know about `Request`/`Response` |
| `infra/db/` | `pg` | contain business rules |
| `app/api/` | `application/` | contain SQL or arithmetic |

**Why a single app.** The challenge requires Next.js and a REST API. Splitting into a
separate Express service would cost roughly 40 minutes of a 6-hour budget on CORS,
a second `package.json`, and process orchestration — with zero gain on the criteria
actually being evaluated. Isolation is achieved through layering rather than through
a network boundary.

**Why not Server Actions.** The deliverable is a set of REST endpoints that a reviewer
must be able to exercise with `curl`. Server Actions would hide them.

**Why no ORM.** Required by the assessment, and genuinely the right call here: the
correctness of this system lives in deferred constraint triggers, `ON CONFLICT`
semantics, and `SELECT ... FOR UPDATE` — all of which an ORM abstracts away or
obscures.

---

## 2. Data model

All money is `BIGINT` cents. All coverage dates are `DATE`. All system timestamps are
`TIMESTAMPTZ`. Business identifiers are `TEXT` (`POL-1001`, `END-2001`, `BILL-3001`)
because the upstream payloads use that shape.

### policies
| Column | Type | Notes |
|---|---|---|
| `policy_id` | TEXT PK | |
| `homeowner_id` | TEXT | |
| `status` | TEXT | CHECK IN (`active`, `cancelled`, `expired`) |
| `term_start`, `term_end` | DATE | CHECK `term_end > term_start` |
| `annual_premium_cents` | BIGINT | current premium; mutable, the events are the audit trail |
| `currency` | CHAR(3) | |

### policy_events — append-only, hash-chained
| Column | Type | Notes |
|---|---|---|
| `policy_id` | TEXT FK | |
| `seq` | INT | UNIQUE(`policy_id`, `seq`) — this is what serialises the chain |
| `event_type` | TEXT | `policy.created`, `endorsement.applied`, `payment.recorded` |
| `payload` | JSONB | canonical business facts of the event |
| `prev_hash` | TEXT | NULL only at `seq = 1` |
| `event_hash` | TEXT | UNIQUE |

### endorsements
`old_premium_cents`, `new_premium_cents`, `delta_cents`, `effective_date`,
`idempotency_key`, FK to policy.

All three amounts are stored deliberately. Proration must be **auditable after the
fact** without recomputing it — and without depending on today's version of the code.

### billing_documents
`doc_type` CHECK IN (`endorsement_adjustment`, `credit_memo`), `amount_cents`,
`currency`, `status` CHECK IN (`open`, `partially_paid`, `paid`), FK to endorsement.

### payments
`external_payment_id`, `amount_cents`, `currency`, `received_at`, `idempotency_key`,
plus `UNIQUE(policy_id, external_payment_id)` — a second, independent line of defence
against duplicate delivery that holds even if the idempotency key is absent or wrong.

### payment_allocations
`(payment_id, billing_document_id, amount_cents)`. Makes the open balance explainable
document by document rather than as a single opaque number.

### ledger_transactions
`source_type`, `source_id` (`END-2001`, `PAY-9001`), `description`, plus
`UNIQUE(source_type, source_id)` — at most one journal entry per business event,
enforced by the database.

### ledger_entries
`transaction_id` FK, `account` CHECK IN (`cash`, `premium_receivable`,
`written_premium`), `direction` CHECK IN (`DR`, `CR`), `amount_cents` CHECK `> 0`.

**Amounts are always positive; the sign is carried by `direction`.** Storing signed
amounts is the classic double-entry modelling mistake: it makes "balanced" mean
"sums to zero", which silently accepts a journal of two credits.

### idempotency_keys
`scope` (`endorsement` | `payment`), `key`, `UNIQUE(scope, key)`, `request_hash`,
`response_json`, `status`.

### rejected_events
`policy_id`, `event_type`, `reason`, `payload`. Audit trail for input that was refused,
kept **outside** the hash chain (see §6).

---

## 3. Invariants enforced by the database

Application code can have bugs. These three rules hold regardless.

1. **Every journal entry balances.** A `CONSTRAINT TRIGGER` on `ledger_entries`,
   declared `DEFERRABLE INITIALLY DEFERRED`, compares `SUM(amount) FILTER (WHERE
   direction = 'DR')` against the `CR` sum for the affected `transaction_id` and
   raises on mismatch. Being deferred, it fires at `COMMIT` — precisely when the
   journal entry is complete. An unbalanced transaction is impossible to commit.

2. **History and ledger are append-only.** `BEFORE UPDATE OR DELETE` triggers on
   `policy_events`, `ledger_transactions` and `ledger_entries` raise an exception.
   Append-only is a property of the schema, not a coding convention. Corrections are
   new reversing entries.

3. **Idempotency is a uniqueness constraint, not a lookup.** `INSERT ... ON CONFLICT
   DO NOTHING` on `idempotency_keys`; inserting zero rows means someone else owns the
   key, so the existing row is read and its `request_hash` compared. A
   read-then-insert check is a race condition under concurrency — two duplicate
   deliveries arriving milliseconds apart would both pass the check.

`billing_documents.status` and `policies.annual_premium_cents` **are** mutable, and
that is intentional: they are derived, current-state projections. The ledger and the
event chain are the immutable source of truth; those two columns are a cache of it.

---

## 4. Proration and rounding

Rules given by the assessment:

```
term_days      = term_end − term_start
remaining_days = term_end − effective_date
delta_cents    = round_half_away_from_zero(
                   (new_annual_premium_cents − old_annual_premium_cents)
                   × remaining_days / term_days
                 )
```

Worked example from the sample data:

```
term_days      = 2027-01-01 − 2026-01-01 = 365
remaining_days = 2027-01-01 − 2026-07-01 = 184
numerator      = (144000 − 120000) × 184 = 4_416_000
4_416_000 / 365 = 12098.630…  →  12099
```

**No floating point participates.** The division is integer division on `BigInt`:
take the quotient truncated toward zero and the remainder; if `2 × |remainder| ≥
|divisor|`, add one unit in the direction of the numerator's sign. That is exactly
half-away-from-zero, and it behaves correctly for negative deltas (premium
decreases), which banker's rounding and `Math.round` do not.

**Day arithmetic must be UTC.** Dates are built with `Date.UTC(y, m-1, d)` from the
`YYYY-MM-DD` string and differenced in milliseconds. Constructing local dates makes
the result depend on the server's timezone and on DST transitions — a proration that
changes by one cent depending on where the process runs.

**`pg` returns `BIGINT` as a string.** Every money column is parsed explicitly at the
repository boundary. Letting the driver's default coercion through is how float
contamination gets in unnoticed.

---

## 5. Ledger effects

Chart of accounts: `cash` (asset), `premium_receivable` (asset), `written_premium`
(revenue).

| Business event | Debit | Credit |
|---|---|---|
| Positive premium delta | `premium_receivable` | `written_premium` |
| Negative premium delta (credit memo) | `written_premium` | `premium_receivable` |
| Payment received | `cash` | `premium_receivable` |

**Open balance** = `premium_receivable` debits − credits. It is derived from the
ledger, not from a stored counter, and it is reconciled against the sum of
outstanding billing documents in the policy view. If the two ever disagree, the API
says so instead of picking one.

---

## 6. Business rules the brief leaves open

These are judgement calls, not requirements. They are listed here because being able
to defend them matters more than the code that implements them.

| Situation | Decision | Rationale |
|---|---|---|
| Policy is not `active` | 422, no writes | An endorsement to a cancelled policy is an operator error, not a financial event |
| `effective_date` outside the term | 422, no writes | Proration would be meaningless or negative |
| Delta is negative | Credit memo + reversing journal entry | Corrections are new entries; nothing is edited |
| Delta is exactly 0 | Record the policy event; no billing document, no journal entry | The endorsement happened; there is nothing to bill and no zero-amount journal noise |
| Payment exceeds open balance | Accept; receivable goes negative (credit on account) | Refunds are explicitly out of scope; the condition surfaces in `suggested_action` |
| Payment allocation across documents | FIFO by issue date | Deterministic and the industry default |
| Currency mismatch | 422, full rollback, row in `rejected_events` | See below |
| Duplicate `external_payment_id`, different key | 409 | The upstream system already used that identifier |

**Why rejected events sit outside the hash chain.** The brief requires that a
wrong-currency payment "fail atomically", and the expected output also contains a
`rejected_events` array. Both are satisfied by rolling back the financial transaction
completely, then recording the rejection in a *separate* transaction against
`rejected_events`. Putting rejections into `policy_events` would mix attempted input
with business facts and would force `verify` to reason about events that have no
accounting effect.

---

## 7. Hash chain

Each event's hash covers a canonical serialisation of its payload plus the previous
hash, so any retroactive edit breaks every subsequent link.

- **Canonical form**: JSON with recursively sorted object keys, no insertion-order
  dependence, no whitespace, integers rendered without exponent notation. Two
  logically identical payloads must produce byte-identical output.
- **Digest**: `sha256(prev_hash ?? "" | "\n" | canonical_payload)`, hex encoded. The
  separator matters — concatenating without a delimiter allows two different
  (prev, payload) pairs to serialise to the same bytes.
- **Genesis**: `seq = 1` is `policy.created` with `prev_hash = NULL`.
- **Seeding uses the same TypeScript implementation** as the runtime, never a SQL
  `pgcrypto` equivalent. Two implementations of canonicalisation will eventually
  diverge, and when they do, `verify` reports failure on data that was always valid.
- **Verification** recomputes the chain in `seq` order and returns
  `{ valid, event_count, broken_at_seq? }`.

Concurrency: the chain is appended inside the same transaction that does the
financial work, after a `SELECT ... FOR UPDATE` on the policy row. That lock is what
prevents two concurrent endorsements from reading the same `prev_hash` and the same
current premium. `UNIQUE(policy_id, seq)` is the backstop if the lock is ever missed.

---

## 8. API contract

| Method | Path | Success | Notes |
|---|---|---|---|
| POST | `/api/policies/:policyId/endorsements` | 201 | `Idempotency-Key` header or `idempotency_key` in body |
| POST | `/api/policies/:policyId/payments` | 201 | Data ingestion only — no provider integration |
| GET | `/api/policies/:policyId` | 200 | State, documents, payments, open balance, plain-English summary |
| GET | `/api/policies/:policyId/ledger` | 200 | Transactions, entries, per-transaction and global balanced flag |
| GET | `/api/policies/:policyId/history/verify` | 200 | Chain verification result |

**Status codes**

| Code | Meaning |
|---|---|
| 201 | Created, effects applied |
| 200 | Idempotent replay — same key, same payload; original response returned verbatim |
| 404 | Unknown policy |
| 409 | Same idempotency key, different payload — or a request already in flight |
| 422 | Validation or business-rule failure (wrong currency, inactive policy, date out of term) |
| 500 | Unexpected; the transaction rolled back |

Every response carries an `idempotency_result` of `applied` or `duplicate_ignored`.

**Transaction boundary**: one database transaction per financial mutation, opened in
the application layer, covering idempotency claim → policy lock → validation →
inserts (endorsement/payment, billing document, journal entry, policy event) →
persisting the response snapshot. Route handlers never open transactions, and no
mutation spans two of them.

---

## 9. Out of scope

Per the brief: no payment provider, gateway, bank, or webhook integration; no card
or credential collection; no authorization, capture, settlement, or refund flow; no
deployment; no auth system; no design system. Payments here are **inbound JSON
records describing money that already moved elsewhere**.

Also deliberately excluded, and worth naming: multi-currency policies, cancellation
and reinstatement, commission and tax splits, dunning, and any notion of a billing
schedule or installment plan.
