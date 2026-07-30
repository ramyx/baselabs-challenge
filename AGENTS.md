<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Base Labs take-home — Policy Administration System

A focused slice of a homeowners-insurance PAS: mid-term endorsement with prorated
premium delta, billing document, received-payment ingestion, double-entry ledger, and
an append-only hash-chained policy history. Take-home assessment for Base Labs,
started 2026-07-30, **6-hour timebox**.

## Read these first

| Doc | What it holds |
|---|---|
| [docs/CHALLENGE.md](docs/CHALLENGE.md) | The assessment brief, transcribed. The source of truth for *what* is required. |
| [docs/DESIGN.md](docs/DESIGN.md) | Architecture, schema spec, invariants, proration, business-rule decisions, API contract. The *why*. |
| [docs/PLAN.md](docs/PLAN.md) | Build order, time budget, per-task ownership, checkpoints. The *when* and *who*. |

## How we work

**Ramiro implements the first instance of every pattern. Claude fills in the siblings
that follow the same shape. We review together after each handoff.**

`docs/PLAN.md` marks every task **R** (Ramiro) or **C** (Claude). The loop: R
implements the pattern-setting piece → we discuss it → C writes the analogous pieces
**following R's conventions, not its own** → R reads the diff and rejects anything he
would not defend out loud.

This exists because the live interview requires explaining the code, defending
decisions, and making a change on the spot. Do not get ahead of R on an **R** task,
and do not impose a different style when writing a **C** task.

## Non-negotiable constraints

- TypeScript. Raw SQL only — **no ORM, no query builder, no migration library**.
- All money is `BIGINT` integer cents. **No floating point anywhere near money.**
- Every financial mutation: one transaction, balanced debits and credits, idempotent.
- `policy_events` and `ledger_*` are append-only. Corrections are new entries, never
  `UPDATE`s. This is enforced by database triggers, not convention.
- No payment-provider integration of any kind. Payments are inbound JSON describing
  money that already moved elsewhere.
- No secrets committed. `.env.example` is versioned; `.env.local` is not.
- Do not hardcode expected sample answers (`12099` must fall out of the arithmetic).
- Keep the dependency list minimal: `pg`, `zod`, and dev tooling. Every extra package
  is another thing to defend in the interview.

## Stack

Next.js 16 (App Router) + React 19, `pg`, `zod`, Vitest, `tsx` for scripts, Tailwind
for the minimal UI. Postgres 16 in Docker Compose on **host port 5434** — 5432 is
taken by a native install and 5433 by an unrelated container on this machine.

## Status

Block 0 (scaffolding) done: `docker compose up -d`, `npm run migrate`, `npm run
db:reset` all work against an empty database. Block 1 (schema) is next — see
`docs/PLAN.md` for the checklist and the R/C split.
