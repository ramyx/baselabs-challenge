import { canonicalise, eventHash } from '@/domain/hashChain';
import { parseCents } from '@/domain/money';
import { config } from 'dotenv';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

config({ path: '.env.local', quiet: true });

// Without this check pg falls back to its own defaults and migrates whatever
// database happens to be listening, instead of failing.
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env.local first.');
    process.exit(1);
}


const client = new Client({ connectionString });

async function run() {
    const policy = JSON.parse(readFileSync(join(process.cwd(), 'fixtures/policy.json'), 'utf8'));

    // The genesis payload is what the chain commits to: business facts only. No
    // timestamps, no run id — anything non-deterministic here would give the same
    // policy a different hash on every reseed.
    const payload = {
        policy_id: policy.policy_id,
        homeowner_id: policy.homeowner_id,
        status: policy.status,
        term_start: policy.term_start,
        term_end: policy.term_end,
        annual_premium_cents: parseCents(policy.annual_premium_cents, 'policy.annual_premium_cents'),
        currency: policy.currency,
    };

    // The same canonicaliser the runtime uses, never a pgcrypto equivalent: two
    // implementations eventually diverge, and then verify reports tampering on data
    // that was always valid.
    const hash = eventHash(null, payload);

    await client.connect();

    try {
        await client.query('BEGIN');

        const inserted = await client.query(
            `INSERT INTO policies (policy_id, homeowner_id, status, term_start, term_end, annual_premium_cents, currency)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (policy_id) DO NOTHING`,
            [
                policy.policy_id,
                policy.homeowner_id,
                policy.status,
                policy.term_start,
                policy.term_end,
                // BIGINT travels as a string; a JS bigint breaks the driver.
                payload.annual_premium_cents.toString(),
                policy.currency,
            ],
        );

        if (inserted.rowCount === 0) {
            await client.query('ROLLBACK');
            console.log(`${policy.policy_id} is already seeded. Run db:reset to start over.`);
            return;
        }

        await client.query(
            `INSERT INTO policy_events (policy_id, seq, event_type, payload, prev_hash, event_hash)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
            // Storing the canonical string itself: the bytes that were hashed and the
            // bytes that were stored cannot drift apart, being one expression.
            [policy.policy_id, 1, 'policy.created', canonicalise(payload), null, hash],
        );

        await client.query('COMMIT');

        console.log(`Seeded ${policy.policy_id}, genesis event ${hash.slice(0, 12)}…`);
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        await client.end();
    }
}

run().catch((err) => {
    console.error('Seed error:', err);
    process.exitCode = 1;
});
