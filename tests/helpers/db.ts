import { config } from 'dotenv';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

config({ path: '.env.local', quiet: true });

// Point the application's pool at the test database before anything imports it.
// Every repository reads DATABASE_URL through getPool(), so this one assignment is
// what keeps a test run away from the development data.
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is not set. Copy .env.example to .env.local first.');
}
process.env.DATABASE_URL = testDatabaseUrl;

/** Applies every migration to the test database, from scratch. */
export async function migrateTestDatabase(): Promise<void> {
    const client = new Client({ connectionString: testDatabaseUrl });
    await client.connect();

    try {
        await client.query('DROP SCHEMA public CASCADE');
        await client.query('CREATE SCHEMA public');

        const dir = join(process.cwd(), 'migrations');
        for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
            await client.query(readFileSync(join(dir, file), 'utf8'));
        }
    } finally {
        await client.end();
    }
}

/**
 * TRUNCATE, not DELETE: row triggers do not fire on TRUNCATE, so the append-only
 * invariant stays armed for the tests that depend on it while the tables still get
 * cleaned between cases. RESTART IDENTITY resets the sequences, so END-2001 and
 * BILL-3001 are the ids in every test rather than only the first.
 */
export async function truncateAll(client: Client): Promise<void> {
    await client.query(`
        TRUNCATE policy_events, payment_allocations, ledger_entries, ledger_transactions,
                 billing_documents, endorsements, payments, idempotency_keys,
                 rejected_events, policies
        RESTART IDENTITY CASCADE
    `);
    await client.query('ALTER SEQUENCE endorsement_id_seq RESTART WITH 2001');
    await client.query('ALTER SEQUENCE billing_document_id_seq RESTART WITH 3001');
    await client.query('ALTER SEQUENCE ledger_transaction_id_seq RESTART WITH 5001');
}

export const SAMPLE_POLICY = {
    policyId: 'POL-1001',
    homeownerId: 'HOME-204',
    status: 'active',
    termStart: '2026-01-01',
    termEnd: '2027-01-01',
    annualPremiumCents: 120000n,
    currency: 'USD',
};

/** The seeded policy plus its genesis event, using the runtime canonicaliser. */
export async function seedSamplePolicy(client: Client): Promise<void> {
    const { canonicalise, eventHash } = await import('@/domain/hashChain');

    const payload = {
        policy_id: SAMPLE_POLICY.policyId,
        homeowner_id: SAMPLE_POLICY.homeownerId,
        status: SAMPLE_POLICY.status,
        term_start: SAMPLE_POLICY.termStart,
        term_end: SAMPLE_POLICY.termEnd,
        annual_premium_cents: SAMPLE_POLICY.annualPremiumCents,
        currency: SAMPLE_POLICY.currency,
    };

    await client.query(
        `INSERT INTO policies (policy_id, homeowner_id, status, term_start, term_end, annual_premium_cents, currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
            SAMPLE_POLICY.policyId,
            SAMPLE_POLICY.homeownerId,
            SAMPLE_POLICY.status,
            SAMPLE_POLICY.termStart,
            SAMPLE_POLICY.termEnd,
            SAMPLE_POLICY.annualPremiumCents.toString(),
            SAMPLE_POLICY.currency,
        ],
    );

    await client.query(
        `INSERT INTO policy_events (policy_id, seq, event_type, payload, prev_hash, event_hash)
         VALUES ($1, 1, 'policy.created', $2::jsonb, NULL, $3)`,
        [SAMPLE_POLICY.policyId, canonicalise(payload), eventHash(null, payload)],
    );
}

export function testClient(): Client {
    return new Client({ connectionString: testDatabaseUrl });
}

export async function counts(client: Client): Promise<Record<string, number>> {
    const { rows } = await client.query(`
        SELECT (SELECT count(*) FROM endorsements)::int         AS endorsements,
               (SELECT count(*) FROM billing_documents)::int    AS billing_documents,
               (SELECT count(*) FROM payments)::int             AS payments,
               (SELECT count(*) FROM payment_allocations)::int  AS allocations,
               (SELECT count(*) FROM ledger_transactions)::int  AS ledger_transactions,
               (SELECT count(*) FROM ledger_entries)::int       AS ledger_entries,
               (SELECT count(*) FROM policy_events)::int        AS policy_events,
               (SELECT count(*) FROM rejected_events)::int      AS rejected_events
    `);

    return rows[0];
}
