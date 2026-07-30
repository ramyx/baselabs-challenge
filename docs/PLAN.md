# Implementation plan

Build order, time budget, ownership, and the checkpoint that proves each block is
done. Design rationale lives in [DESIGN.md](./DESIGN.md).

Total budget: **6 hours**, per the assessment timebox.

---

## How we work

**Ramiro implements the first instance of every pattern. Claude fills in the
siblings that follow the same shape. We review together after each handoff.**

| Marker | Meaning |
|---|---|
| **R** | Ramiro writes it — this is where the pattern gets decided |
| **C** | Claude writes it — mirrors the pattern R just established |
| **R+C** | Written together, or drafted by C and owned by R |

The loop for every block:

1. R implements the pattern-setting piece.
2. We talk through it: what R chose, what is load-bearing, what would break.
3. C writes the analogous pieces **following R's conventions**, not its own.
4. R reads the diff and pushes back. Anything R would not defend out loud gets
   rewritten.

Rationale: the live interview requires explaining the code, defending decisions, and
making a change on the spot. Owning the first instance of each pattern means R owns
the reasoning; the siblings are mechanical repetition of a decision already made.

---

## Block 0 — Scaffolding · 20 min

| # | Task | Owner |
|---|---|---|
| 0.1 | `create-next-app` (TS, App Router, src dir, Tailwind, import alias `@/*`) | R |
| 0.2 | Deps: runtime `pg` + `zod`; dev `@types/pg`, `vitest`, `tsx`, `dotenv` | R |
| 0.3 | `docker-compose.yml` — Postgres 16, named volume, port **5434:5432** | C |
| 0.4 | `.env.example` (`DATABASE_URL`, `TEST_DATABASE_URL`), `.env.local` gitignored | C |
| 0.5 | `scripts/migrate.ts` — the migration runner | R |
| 0.6 | `db:reset` script (drop + recreate schema) | C |

**Port 5434** — 5432 is held by a native Postgres 16 on this machine, and 5433 by an
unrelated container. Everything reads the port from `DATABASE_URL`, so a reviewer on
a clean machine can move it back to 5432 by editing one line.

**Nothing beyond those six dependencies.** Every extra package is another question to
answer in the interview, for no evaluation credit.

**Migration runner shape:** a `schema_migrations(filename PK, applied_at)` table; read
`migrations/*.sql` sorted by name; apply each pending file **inside its own
transaction** (`BEGIN` → run SQL → record the filename → `COMMIT`); stop on the first
failure.

> **Checkpoint:** run `npm run migrate` twice. The second run reports zero pending and
> touches nothing.

---

## Block 1 — Schema · 40 min

| # | Task | Owner |
|---|---|---|
| 1.1 | `001_init.sql` — `policies`, `policy_events`, `endorsements` | R |
| 1.2 | `001_init.sql` — `billing_documents`, `payments`, `payment_allocations`, `ledger_transactions`, `ledger_entries`, `idempotency_keys`, `rejected_events` | C |
| 1.3 | `002_constraints.sql` — deferred balance trigger | R |
| 1.4 | `002_constraints.sql` — append-only triggers, indexes | C |
| 1.5 | `fixtures/` — `policy.json`, `events.json`, `business-rules.txt` verbatim from the brief | C |
| 1.6 | `scripts/seed.ts` — reads the fixtures, writes the genesis event | R |

R sets the conventions in 1.1 (naming, `CHECK` style, FK actions, timestamp defaults)
and the hardest trigger in 1.3; C repeats them across the remaining tables.

Column-level spec: [DESIGN.md §2](./DESIGN.md#2-data-model). Invariants and why they
live in the database: [§3](./DESIGN.md#3-invariants-enforced-by-the-database).

1.6 waits on Block 2 — the genesis hash must come from the same canonicaliser the
runtime uses, never from a SQL `pgcrypto` equivalent.

> **Checkpoint — run both in `psql`, they are the demo material for the video:**
> - Insert a journal entry of DR 100 / CR 90 → must fail at `COMMIT`, not before.
> - `UPDATE policy_events SET payload = '{}'` → must raise.

---

## Block 2 — Pure domain + unit tests · 50 min

| # | Task | Owner |
|---|---|---|
| 2.1 | `domain/money.ts` — cents parsing at the `pg` boundary | R |
| 2.2 | `domain/proration.ts` — `roundHalfAwayFromZero` + `computeDelta` | R |
| 2.3 | `proration.test.ts` | R |
| 2.4 | `domain/hashChain.ts` — canonicalise + `eventHash` | C |
| 2.5 | `domain/accounts.ts` — journal builders + `assertBalanced` | C |
| 2.6 | `hashChain.test.ts`, `accounts.test.ts` | C |

The two places where money is actually lost: [DESIGN.md §4](./DESIGN.md#4-proration-and-rounding)
(integer division, UTC day arithmetic) and [§7](./DESIGN.md#7-hash-chain) (canonical form).

Test cases that must exist for 2.3: the sample data yields exactly `12099`; a `.5`
case rounds away from zero in **both** signs; negative delta; zero delta; a full-term
endorsement (`effective_date == term_start`) returns the full premium difference.

For 2.6: the same payload with keys in a different insertion order produces an
identical hash; changing one cent changes the hash; a chain of three events verifies,
and tampering with the middle one breaks it at that `seq`.

> **Checkpoint:** `12099` falls out of the arithmetic. Grep the repo for the literal —
> it must appear only in tests and fixtures.

---

## Block 3 — POST endorsements · 70 min

The hardest block. Everything after it is a variation on it.

| # | Task | Owner |
|---|---|---|
| 3.1 | `infra/db/pool.ts` + `withTransaction` helper | R |
| 3.2 | `infra/idempotency.ts` — claim / replay / conflict | R |
| 3.3 | `infra/db/repositories/policyRepo.ts` (incl. `SELECT ... FOR UPDATE`) | R |
| 3.4 | `application/applyEndorsement.ts` — the full transaction | R |
| 3.5 | Remaining repositories: billing, ledger, events, payments | C |
| 3.6 | `app/api/.../endorsements/route.ts` — zod schema, error→status mapping | C |

Sequence inside the single transaction:

```
claim idempotency key  →  SELECT policy FOR UPDATE  →  validate status/dates
  →  compute delta  →  insert endorsement
  →  insert billing document          (skipped when delta = 0)
  →  insert ledger transaction + entries   (skipped when delta = 0)
  →  read last seq/hash, append policy event
  →  store the response snapshot
COMMIT
```

The `FOR UPDATE` is load-bearing twice over: it serialises concurrent endorsements so
they cannot read the same `prev_hash`, and so they cannot both read the same
pre-endorsement premium.

Status mapping: [DESIGN.md §8](./DESIGN.md#8-api-contract).

> **Checkpoint:** POST the sample endorsement twice. First → 201. Second → 200,
> byte-identical body, and `SELECT count(*) FROM ledger_transactions` still returns 1.
> Then POST the same key with a changed amount → 409.

---

## Block 4 — POST payments · 40 min

| # | Task | Owner |
|---|---|---|
| 4.1 | `application/recordPayment.ts` — mirrors 3.4 | C |
| 4.2 | FIFO allocation across open billing documents | C |
| 4.3 | Currency rejection → rollback + `rejected_events` in a separate transaction | C |
| 4.4 | `app/api/.../payments/route.ts` | C |

Fully C, because it is the mirror image of Block 3 — provided R is satisfied with how
Block 3 came out. If not, we fix Block 3 first; this block inherits every one of its
decisions.

Currency is validated **before any write**. The rejection row is written afterwards,
on its own connection, so the financial rollback stays total.

> **Checkpoint:** `PAY-9001` twice → one payment row, one journal entry, second
> response flagged `duplicate_ignored`. `PAY-9002` (EUR) → 422, zero financial rows,
> one row in `rejected_events`.

---

## Block 5 — Read endpoints · 30 min

| # | Task | Owner |
|---|---|---|
| 5.1 | `GET /api/policies/:id` — state, documents, payments, open balance, summary | R |
| 5.2 | `GET /api/policies/:id/ledger` | C |
| 5.3 | `GET /api/policies/:id/history/verify` | C |

Open balance is derived from the ledger (`premium_receivable` DR − CR) and reconciled
against outstanding billing documents. When they disagree, the response says so rather
than silently preferring one.

The plain-English summary and `suggested_action` are required output fields, not
decoration — this is what the "founders and operators can understand it" criterion is
measuring.

> **Checkpoint:** the `GET` response carries every field in the brief's *Required
> Output Fields* list. Check them off one by one against the PDF.

---

## Block 6 — Integration tests · 45 min

Against a real Postgres (`TEST_DATABASE_URL`), migrated once, truncated between tests.
The five the brief names explicitly:

| # | Test | Owner |
|---|---|---|
| 6.1 | Duplicate endorsement delivery → no duplicate effects | R |
| 6.2 | Wrong currency → 422 and zero financial rows | C |
| 6.3 | Balanced ledger writes; unbalanced insert rejected by the trigger | C |
| 6.4 | History verification passes; tampered chain fails at the right `seq` | C |
| 6.5 | Proration end-to-end through the HTTP layer | C |

6.3 must assert the *database* rejects the bad write — that is the difference between
testing the invariant and testing the code that happens to respect it today.

> **Checkpoint:** `npm test` green from a clean `db:reset`.

---

## Block 7 — Minimal frontend · 50 min

| # | Task | Owner |
|---|---|---|
| 7.1 | Policy state view — id, status, premium, currency, term, open balance, chain status | R |
| 7.2 | Timeline: events, billing documents, payments, ledger summary | C |
| 7.3 | Apply Endorsement form | C |
| 7.4 | Record Received Payment form (**no card or bank fields**) | C |
| 7.5 | Loading / success / validation-error / server-error states | C |

Not judged on polish. It is judged on making the backend workflow legible: the
duplicate-submission result and the currency rejection must both be visible in the
UI, because those are the two moments the video needs to show.

> **Checkpoint:** submit the same endorsement twice from the form — the UI states
> plainly that it was a duplicate and that nothing changed.

---

## Block 8 — README and non-functional notes · 25 min

| # | Task | Owner |
|---|---|---|
| 8.1 | README skeleton: how to run, API design, schema, business rules | C |
| 8.2 | On-call section: monitoring and recovery | R+C |
| 8.3 | "How AI was used and what was verified manually" | R |
| 8.4 | "What I would improve with more time" | R |

8.3 and 8.4 are R's alone. They are the sections the interviewer reads most closely,
and they only work in a real voice.

**On-call content** — the brief asks for it and most candidates skip it:
- Golden signals: endorsement/payment error rate, idempotency-conflict (409) rate,
  p99 transaction duration, count of unbalanced-journal exceptions (must be zero).
- The two alerts that matter: any deferred-constraint violation reaching production,
  and any `history/verify` returning invalid.
- Recovery: the ledger and the event chain are append-only, so recovery is *always*
  a compensating entry, never an `UPDATE`. Point-in-time restore is the fallback for
  corruption, not for business errors.
- The reconciliation job that should exist: nightly `SUM(DR) = SUM(CR)` over the whole
  ledger, plus chain verification for every policy.

---

## Video outline (post-build)

The brief lists eight things the walkthrough must cover:

1. What it is and how to run it
2. Schema, invariants, transaction boundaries
3. Proration and the rounding rule
4. Duplicate endorsements and duplicate payment ingestion
5. How the ledger stays balanced ← *show the `psql` failure from Block 1*
6. How the frontend consumes the API
7. One rejected path ← *the EUR payment*
8. AI usage and what would come next

Ten minutes is short. Rehearse #3 and #5 — those are the two that demonstrate
financial judgement, and they are the ones candidates rush.
