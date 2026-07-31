import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrateTestDatabase, seedSamplePolicy, testClient, truncateAll } from '../helpers/db';
import { getVerifyRequest, postEndorsementRequest, postPaymentRequest } from '../helpers/http';

const client = testClient();

beforeAll(async () => {
    await migrateTestDatabase();
    await client.connect();
});

afterAll(async () => {
    await client.end();
    const { getPool } = await import('@/infra/db/pool');
    await getPool().end();
});

beforeEach(async () => {
    await truncateAll(client);
    await seedSamplePolicy(client);
});

async function buildThreeEventChain() {
    await postEndorsementRequest(
        'POL-1001',
        { effective_date: '2026-07-01', new_annual_premium_cents: 144000 },
        'END-2001',
    );
    await postPaymentRequest(
        'POL-1001',
        {
            external_payment_id: 'PAY-9001',
            amount_cents: 12099,
            currency: 'USD',
            received_at: '2026-07-03T18:30:00Z',
        },
        'PAY-9001',
    );
}

/** The only way to rewrite history is to take the trigger down first. */
async function tamper(sql: string, params: unknown[] = []) {
    await client.query('ALTER TABLE policy_events DISABLE TRIGGER policy_events_append_only');
    await client.query(sql, params);
    await client.query('ALTER TABLE policy_events ENABLE TRIGGER policy_events_append_only');
}

describe('policy history', () => {
    it('verifies an untouched chain', async () => {
        await buildThreeEventChain();

        const response = await getVerifyRequest('POL-1001');

        expect(response.status).toBe(200);
        expect(response.body.valid).toBe(true);
        expect(response.body.event_count).toBe(3);
        expect(response.body.broken_at_seq).toBeUndefined();
    });

    it('refuses an UPDATE on policy_events outright', async () => {
        await buildThreeEventChain();

        await expect(client.query(`UPDATE policy_events SET payload = '{}'::jsonb WHERE seq = 2`))
            .rejects.toThrow(/append-only/);
        await expect(client.query('DELETE FROM policy_events WHERE seq = 2'))
            .rejects.toThrow(/append-only/);
    });

    it('fails at the tampered seq when the payload is rewritten', async () => {
        await buildThreeEventChain();

        await tamper(
            `UPDATE policy_events SET payload = jsonb_set(payload, '{delta_cents}', '99999') WHERE seq = 2`,
        );

        const response = await getVerifyRequest('POL-1001');

        expect(response.body.valid).toBe(false);
        // Not 1, not 3: the chain names where it first breaks.
        expect(response.body.broken_at_seq).toBe(2);
        expect(response.body.reason).toMatch(/event_hash/);
    });

    it('fails at the tampered seq when the hash is rewritten to match', async () => {
        await buildThreeEventChain();

        // Rewriting the stored hash instead of the payload breaks the *next* link,
        // because event 3 recorded the old hash as its parent.
        await tamper(`UPDATE policy_events SET event_hash = repeat('f', 64) WHERE seq = 2`);

        const response = await getVerifyRequest('POL-1001');

        expect(response.body.valid).toBe(false);
        expect(response.body.broken_at_seq).toBe(2);
    });

    it('detects a removed event through the gap in seq', async () => {
        await buildThreeEventChain();

        await tamper('DELETE FROM policy_events WHERE seq = 2');

        const response = await getVerifyRequest('POL-1001');

        expect(response.body.valid).toBe(false);
        expect(response.body.broken_at_seq).toBe(3);
    });

    it('will not let two events share a seq', async () => {
        await buildThreeEventChain();

        await expect(client.query(
            `INSERT INTO policy_events (policy_id, seq, event_type, payload, prev_hash, event_hash)
             VALUES ('POL-1001', 2, 'payment.recorded', '{}'::jsonb, 'whatever', 'unique-hash')`,
        )).rejects.toThrow(/duplicate key|policy_events_pkey/);
    });
});
