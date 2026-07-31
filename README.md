# Policy Administration System — focused slice

A homeowners policy receives a mid-term endorsement that changes its annual premium.
The system prorates the delta to the cent, issues a billing document, ingests payment
data that another system already processed, posts balanced double-entry ledger
effects, and keeps an append-only hash-chained policy history.

Take-home assessment for Base Labs. Built inside the 6-hour timebox.

**TypeScript · Next.js 16 (App Router) · Postgres 16 · raw SQL, no ORM · `pg` + `zod`
and nothing else at runtime.**

---

## How to run

Requires Docker and Node 20+.

```bash
cp .env.example .env.local     # local-only credentials; .env.local is gitignored
docker compose up -d           # Postgres 16 on host port 5434
npm install
npm run migrate                # applies migrations/*.sql
npm run seed                   # POL-1001 and its genesis event
npm run dev                    # http://localhost:3000
```

The UI opens on the seeded policy. `npm test` runs the unit and integration suites
against `pas_test`, a separate database on the same instance.

**Port 5434**, not 5432, because a native Postgres already holds 5432 on the machine
this was built on. Everything reads the port from `DATABASE_URL`, so one line in
`.env.local` moves it back.

| Command | |
|---|---|
| `npm run migrate` | apply pending migrations; running twice is a no-op |
| `npm run seed` | seed the sample policy; running twice reports "already seeded" |
| `npm run db:reset` | drop the schema and re-migrate |
| `npm test` | 70 tests — unit plus integration against a real Postgres |
| `npm run lint` | eslint |

### Exercise it with curl

```bash
BASE=http://localhost:3000/api/policies/POL-1001

# apply the endorsement -> 201
curl -X POST $BASE/endorsements -H 'content-type: application/json' \
  -H 'Idempotency-Key: END-2001' \
  -d '{"effective_date":"2026-07-01","new_annual_premium_cents":144000,"reason":"Water-shutoff discount removed"}'

# deliver it again -> 200, identical body, no new effects
curl -X POST $BASE/endorsements -H 'content-type: application/json' \
  -H 'Idempotency-Key: END-2001' \
  -d '{"effective_date":"2026-07-01","new_annual_premium_cents":144000,"reason":"Water-shutoff discount removed"}'

# record the payment -> 201, then again -> 200
curl -X POST $BASE/payments -H 'content-type: application/json' \
  -d '{"external_payment_id":"PAY-9001","amount_cents":12099,"currency":"USD","received_at":"2026-07-03T18:30:00Z"}'

# wrong currency -> 422, zero financial rows, one row in rejected_events
curl -X POST $BASE/payments -H 'content-type: application/json' \
  -d '{"external_payment_id":"PAY-9002","amount_cents":5000,"currency":"EUR","received_at":"2026-07-04T10:00:00Z"}'

curl $BASE | jq            # state, documents, payments, balance, summary
curl $BASE/ledger | jq     # journal entries and balanced flags
curl $BASE/history/verify | jq
```

---

## API design

| Method | Path | Success | |
|---|---|---|---|
| POST | `/api/policies/:policyId/endorsements` | 201 | `Idempotency-Key` header or `idempotency_key` in the body |
| POST | `/api/policies/:policyId/payments` | 201 | data ingestion only; the key defaults to `external_payment_id` |
| GET | `/api/policies/:policyId` | 200 | state, documents, payments, balance, plain-English summary |
| GET | `/api/policies/:policyId/ledger` | 200 | transactions, entries, per-transaction and global balanced flags |
| GET | `/api/policies/:policyId/history/verify` | 200 | chain verification |

| Status | Meaning |
|---|---|
| 201 | created, effects applied |
| 200 | idempotent replay — same key, same payload, original response returned |
| 404 | unknown policy |
| 409 | same key with a different payload, an identical request still in flight, or an `external_payment_id` already used under another key |
| 422 | validation failure, or a business rule refusing the request |
| 500 | unexpected; the transaction rolled back |

Every mutation response carries `idempotency_result`: `applied` or `duplicate_ignored`.

**Transaction boundary.** One database transaction per financial mutation, opened in
the application layer. Route handlers parse, validate and map errors; they never open
a transaction and never contain SQL or arithmetic. No mutation spans two transactions.

```
claim idempotency key → SELECT policy FOR UPDATE → validate → compute delta
  → insert endorsement → billing document → journal entry     (both skipped when delta = 0)
  → read chain tip → append policy event → store response snapshot
COMMIT
```

**Idempotency is a uniqueness constraint, not a lookup.** The claim is
`INSERT ... ON CONFLICT DO NOTHING` on `idempotency_keys`; inserting zero rows means
someone else owns the key, so the existing row is read and its `request_hash`
compared. Read-then-insert is a race two duplicate deliveries milliseconds apart both
win. A concurrent uncommitted claim makes the `INSERT` wait rather than guess.

The request hash covers the **canonicalised business content** of the request, so a
client that reorders its JSON keys replays instead of receiving a 409.

**Layering.**

| Layer | May depend on | Never |
|---|---|---|
| `domain/` | nothing | `pg`, `next`, the clock |
| `application/` | `domain/`, repositories | `Request` / `Response` |
| `infra/db/` | `pg` | business rules |
| `app/api/` | `application/` | SQL or arithmetic |

---

## SQL schema

Ten tables in `migrations/001_init.sql`, invariants in `002_constraints.sql`, one
column added in `003_idempotency_replays.sql`.

```
policies ─┬─ policy_events        append-only, hash-chained: (policy_id, seq) PK
          ├─ endorsements ── billing_documents ── payment_allocations ── payments
          ├─ ledger_transactions ── ledger_entries    both append-only
          └─ rejected_events      refused input, deliberately no FK
             idempotency_keys     PK (scope, key)
```

All money is `BIGINT` integer cents. Coverage dates are `DATE`, system timestamps
`TIMESTAMPTZ`. Ids we mint (`END-2001`, `BILL-3001`, `TXN-5001`) come from sequences,
so the sample's ids fall out of the arithmetic rather than being hardcoded. Every
foreign key is `ON DELETE RESTRICT`: an audit trail is never removed as a side effect
of deleting something else.

### Three invariants live in the database

**1. Every journal entry balances.** A `CONSTRAINT TRIGGER` on `ledger_entries`,
`DEFERRABLE INITIALLY DEFERRED`, compares the DR and CR sums for the transaction. Being
deferred, it fires at `COMMIT` — the only moment a journal entry is complete. A
non-deferred check would reject the first insert of every legitimate two-sided entry.

```sql
BEGIN;
INSERT INTO ledger_entries (...) VALUES (..., 'DR', 100);   -- ok
INSERT INTO ledger_entries (...) VALUES (..., 'CR',  90);   -- ok
COMMIT;
ERROR:  ledger transaction TXN-5001 is unbalanced: debits 100, credits 90
```

**Amounts are always positive and the sign is carried by `direction`.** Storing signed
amounts makes "balanced" mean "sums to zero", which silently accepts a journal of two
credits.

**2. History and the ledger are append-only.** `BEFORE UPDATE OR DELETE` triggers on
`policy_events`, `ledger_transactions` and `ledger_entries` raise. Corrections are new
compensating rows, never edits.

```sql
UPDATE policy_events SET payload = '{}';
ERROR:  policy_events is append-only: UPDATE is not allowed. Write a compensating row instead.
```

Row triggers do not fire on `TRUNCATE`, which is how the integration tests reset
between cases without disarming the invariant.

**3. Idempotency is enforced by `UNIQUE`**, as above.

`billing_documents.status` and `policies.annual_premium_cents` *are* mutable, on
purpose: they are current-state projections of the ledger and the event stream, which
are the immutable source of truth.

---

## Business rules

Rules the brief specified:

- `term_days = term_end − term_start`, `remaining_days = term_end − effective_date`
- `delta = round_half_away_from_zero((new − old) × remaining_days / term_days)`
- positive delta: DR `premium_receivable` / CR `written_premium`
- payment received: DR `cash` / CR `premium_receivable`

Judgement calls we made, which matter more than the code implementing them:

| Situation | Decision | Why |
|---|---|---|
| Policy is not `active` | 422, no writes | an endorsement to a cancelled policy is an operator error, not a financial event |
| `effective_date` outside the term | 422, no writes | proration would be meaningless |
| Delta is negative | credit memo + reversing journal entry | corrections are new entries; nothing is edited |
| Delta is exactly 0 | record the event; no document, no journal entry | the endorsement happened; there is nothing to bill and no zero-amount noise |
| Payment exceeds the open balance | accept; the receivable goes negative | credit on account. Refunds are out of scope, and the condition surfaces in `suggested_action` |
| Allocation across documents | FIFO by issue date | deterministic and the industry default. Credit memos are excluded: they are money owed to the homeowner, not a charge a payment settles |
| Currency mismatch | 422, full rollback, row in `rejected_events` | see below |
| Duplicate `external_payment_id` under a new key | 409 | the upstream system already used that identifier |

**Why rejections sit outside the hash chain.** The currency check runs before any
write, so the financial transaction rolls back completely. The rejection is then
recorded on a *separate connection*, which is why `rejectedEventRepo` takes a pool
connection rather than a transaction client — it must not be able to resurrect any
part of what just rolled back. Putting rejections into `policy_events` would mix
attempted input with business facts and force verification to reason about events
with no accounting effect.

### Proration and rounding

```
term_days      = 2027-01-01 − 2026-01-01 = 365
remaining_days = 2027-01-01 − 2026-07-01 = 184
(144000 − 120000) × 184 = 4_416_000
4_416_000 / 365 = 12098.63…  →  12099
```

**No floating point participates.** The division is integer division on `BigInt`:
truncate toward zero, then `2|remainder| ≥ |divisor|` asks whether the fraction reached
one half without ever building it.

Two details that are one cent each, and that this rounding gets right:

- **The adjustment takes its sign from the operands, not from the quotient.** `-5/10`
  truncates to `0n`, which carries no sign, yet must round to `-1n`.
- **`Math.round` breaks ties toward +∞** — `Math.round(-2.5)` is `-2` — so it loses a
  cent every time a premium goes down. There is a test asserting exactly this.

**Day arithmetic is UTC throughout.** `new Date('2026-01-01')` parses as UTC, but
`new Date('2026-01-01T00:00:00')` parses as local time, which would make a proration
depend on where the process runs. Dates are built with `Date.UTC` and differenced in
milliseconds.

**`pg` returns `BIGINT` as a string**, because 2⁶³ exceeds `Number.MAX_SAFE_INTEGER`.
Every money column is parsed explicitly at the repository boundary by
`domain/money.ts`, which does not trust `BigInt()` to validate: `BigInt("")` is `0n`,
`BigInt(" 12 ")` trims, `BigInt("0x10")` reads hex and `BigInt(true)` is `1n`. A regex
decides what is money; `BigInt` only converts.

### The hash chain

`sha256(prev_hash ?? "" | "\n" | canonical_payload)`, hex. The newline matters:
concatenating without a delimiter lets two different (prev, payload) pairs serialise to
identical bytes.

Canonical form is JSON with **recursively sorted keys**. That is not tidiness — `JSONB`
does not preserve key order, so a hash over insertion order could never be recomputed
from the stored row, and verification would be impossible. Seeding uses the same
TypeScript implementation as the runtime, never a `pgcrypto` equivalent: two
canonicalisers eventually diverge, and then `verify` reports tampering on data that was
always valid.

Verification recomputes the chain in `seq` order and returns
`{ valid, event_count, broken_at_seq?, reason? }`. Naming the `seq` is the difference
between a report and an alert someone can act on.

Concurrency is handled by `SELECT ... FOR UPDATE` on the policy row, held for the whole
transaction. It is load-bearing twice over: two concurrent endorsements cannot read the
same current premium, and cannot read the same chain tip and both append `seq = n`.
`UNIQUE (policy_id, seq)` is the backstop if the lock is ever missed.

---

## Tests

`npm test` — 70 tests, unit and integration, from a clean database.

Unit tests cover the two places money is actually lost: proration and rounding
(`12099` falls out of the arithmetic; `grep` finds that literal only in tests and
fixtures), and canonicalisation (the same payload with keys in a different insertion
order hashes identically; one cent changes the hash).

Integration tests run against a real Postgres, migrated once per file and truncated
between cases, calling the route handlers directly — real zod schemas, real error
mapping, real status codes. They cover the five things the brief names:

1. **Duplicate endorsement delivery** — five deliveries leave one endorsement, one
   document, one journal entry, two chain events and `replay_count = 4`. Counts are
   asserted as one whole object so a duplicated effect in an unwatched table still
   fails. The premium assertion is the one no constraint would catch: it is written
   from a value derived from the previous premium, so applying twice is not a no-op.
2. **Wrong currency** — 422, zero financial rows, one row in `rejected_events`.
3. **Balanced ledger writes** — and an unbalanced insert made *outside the application
   entirely*, watching both inserts succeed and the failure land at `COMMIT`. That is
   the difference between testing the invariant and testing the code that happens to
   respect it today.
4. **History verification** — passes on an untouched chain; tampering with the middle
   event breaks it at that `seq` and not at the first or last. The test has to disable
   the append-only trigger to tamper at all, which is itself the point.
5. **Proration end to end** through the HTTP layer, including the credit memo, the zero
   delta, and a second endorsement prorating against the premium the first one wrote.

---

## Monitoring and recovery on-call

**Golden signals.** Error rate on the two POST endpoints split by status — a rising 409
rate means an upstream sender is reusing keys with changed payloads, which is a
different incident from a rising 500 rate. p99 transaction duration, and lock wait time
on `policies`: the `FOR UPDATE` serialises endorsements per policy, so contention shows
up as latency before it shows up as errors.

**The two alerts that page.** Any deferred-constraint violation reaching production —
an unbalanced journal entry should be impossible, so one occurrence means a code path
is building journals wrong and the count must be zero, not low. And any
`history/verify` returning `valid: false`, which means either a bug in canonicalisation
or an actual rewrite of history; both are urgent and neither is self-healing.

**Recovery is always a compensating entry, never an `UPDATE`.** The ledger and the
event chain are append-only by trigger, so this is enforced rather than remembered. A
wrong endorsement is corrected by a reversing endorsement, which leaves both facts
visible. Point-in-time restore is the answer to corruption, not to business errors —
restoring to undo a business mistake also discards every legitimate transaction that
happened after it.

**The reconciliation job that should exist.** Nightly: `SUM(DR) = SUM(CR)` over the
whole ledger, chain verification for every policy, and the balance reconciliation the
policy view already performs — ledger receivable against outstanding charges minus
unallocated payments — run across all policies rather than one at a time. All three are
cheap, and each one fails loudly for a different reason.

**What to look at first when a payment "did not arrive".** `rejected_events` before
anything else: a refused payment leaves no financial rows anywhere by design, so it is
invisible in every other table. Then `idempotency_keys` for the external id, which
distinguishes "never delivered" from "delivered and replayed".

---

## How AI was used, and what was verified manually

I used AI through Claude Code, because I think AI tools today write better code than a
person does. For this assessment we worked as a team: I directed the development and
the AI executed.

We designed the solution first, and the design was approved by me before any code
existed — `docs/DESIGN.md` and `docs/PLAN.md` were written before `migrations/`. Then
we agreed on a build plan in which I implemented the most important part of each block,
or a significant piece of it, and let the AI write the remaining parts that were less
important or repeated a shape I had already set. Every task in `docs/PLAN.md` is marked
with who owned it.

I also took care with the parts that matter most. Where I needed to understand
something deeply — the deferred balance trigger, the proration and its rounding rule,
the `FOR UPDATE` and the transaction boundary — I asked the AI to explain it step by
step, and I did not move on until I could explain it back.

At the end I tested manually and verified that everything we built works together as a
whole. I tried different cases, and some of them turned up errors and improvements that
the automated tests had not caught.

The git history reflects this: the commit messages record the reasoning behind each
decision, not just what changed.

## What I would improve with more time

There is always something to improve. Still, it is remarkable that in this little time,
working as a good team with AI, you can build a solution this fast and this accurate —
so I do not see large changes to make at a glance. Changes usually arrive with changing
requirements, or as security improvements, and for the scope we handled this is a very
solid solution.

If the use cases grow and the number of users grows, there would be improvements to
make: a more decoupled architecture, and performance work — optimisations and caching.

Observability is the other one, and it is the gap I would close first. Everything in the
on-call section above exists on paper only: today the service logs to stdout and
measures nothing. It needs structured logs with a request id carried through the
transaction, metrics for the golden signals — error rate by status, 409 rate, p99
transaction duration, unbalanced-journal exceptions — and traces on the two POST paths,
so that those numbers are measured rather than assumed. Without that, the two alerts I
described cannot actually fire.

But that is another story.

---

## Out of scope

Per the brief: no payment provider, gateway, bank or webhook integration; no card
numbers or credentials; no authorization, capture, settlement or refund flow; no
deployment; no auth system; no design system. Payments here are **inbound JSON records
describing money that already moved elsewhere** — there is nowhere in the schema to put
a card number.

Also deliberately excluded, and worth naming: multi-currency policies, cancellation and
reinstatement, commission and tax splits, dunning, and any notion of a billing schedule
or instalment plan.

Design rationale lives in [docs/DESIGN.md](docs/DESIGN.md), the build order and
ownership split in [docs/PLAN.md](docs/PLAN.md), and the transcribed brief in
[docs/CHALLENGE.md](docs/CHALLENGE.md).
