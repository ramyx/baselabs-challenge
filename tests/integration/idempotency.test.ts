import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { counts, migrateTestDatabase, seedSamplePolicy, testClient, truncateAll } from '../helpers/db';
import { getPolicyRequest, postEndorsementRequest } from '../helpers/http';

const client = testClient();

const ENDORSEMENT = {
    effective_date: '2026-07-01',
    new_annual_premium_cents: 144000,
    reason: 'Water-shutoff discount removed',
};

/** Exactly one endorsement's worth of effects, and nothing else. */
const AFTER_ONE_ENDORSEMENT = {
    endorsements: 1,
    billing_documents: 1,
    ledger_transactions: 1,
    ledger_entries: 2,
    policy_events: 2,
    payments: 0,
    allocations: 0,
    rejected_events: 0,
};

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

describe('duplicate endorsement delivery', () => {
    it('applies once and replays the second time', async () => {
        const first = await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        const second = await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');

        expect(first.status).toBe(201);
        expect(second.status).toBe(200);
        expect(first.body.idempotency_result).toBe('applied');
        expect(second.body.idempotency_result).toBe('duplicate_ignored');
    });

    it('leaves exactly one endorsement worth of effects', async () => {
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');

        // Asserted as a whole object rather than field by field, so a duplicated
        // effect in a table nobody thought to check still fails the test.
        expect(await counts(client)).toEqual(AFTER_ONE_ENDORSEMENT);
    });

    it('moves the premium once, not twice', async () => {
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');

        // The effect no constraint would have caught: the premium is written from a
        // value derived from the previous one, so applying twice is not a no-op.
        const view = await getPolicyRequest('POL-1001');
        expect(view.body.annual_premium_cents).toBe(144000);

        const endorsements = view.body.endorsements as { delta_cents: number }[];
        expect(endorsements).toHaveLength(1);
        expect(endorsements[0].delta_cents).toBe(12099);
        expect(view.body.open_balance_cents).toBe(12099);
    });

    it('returns the same facts both times', async () => {
        const first = await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        const second = await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');

        const firstFacts = { ...first.body, idempotency_result: undefined };
        const secondFacts = { ...second.body, idempotency_result: undefined };

        // Byte-identical, not merely deep-equal: the snapshot round-trips through
        // JSONB, which reorders keys, so both paths sort them before returning.
        expect(JSON.stringify(secondFacts)).toBe(JSON.stringify(firstFacts));
    });

    it('does not extend the hash chain on a replay', async () => {
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        const { rows: before } = await client.query('SELECT seq, event_hash FROM policy_events ORDER BY seq');

        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        const { rows: after } = await client.query('SELECT seq, event_hash FROM policy_events ORDER BY seq');

        expect(after).toEqual(before);
        expect(after).toHaveLength(2);
    });

    it('survives five deliveries and counts four replays', async () => {
        for (let delivery = 0; delivery < 5; delivery++) {
            await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        }

        expect(await counts(client)).toEqual(AFTER_ONE_ENDORSEMENT);

        const { rows } = await client.query(
            `SELECT replay_count FROM idempotency_keys WHERE scope = 'endorsement' AND idempotency_key = 'END-2001'`,
        );
        expect(rows[0].replay_count).toBe(4);
    });

    it('rejects the same key with a different payload and changes nothing', async () => {
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');

        const conflict = await postEndorsementRequest(
            'POL-1001',
            { ...ENDORSEMENT, new_annual_premium_cents: 150000 },
            'END-2001',
        );

        expect(conflict.status).toBe(409);
        expect(conflict.body.error).toBe('idempotency_conflict');
        expect(await counts(client)).toEqual(AFTER_ONE_ENDORSEMENT);

        const view = await getPolicyRequest('POL-1001');
        expect(view.body.annual_premium_cents).toBe(144000);
    });

    it('replays a delivery whose JSON keys arrive in a different order', async () => {
        const first = await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        const shuffled = await postEndorsementRequest(
            'POL-1001',
            {
                reason: ENDORSEMENT.reason,
                new_annual_premium_cents: ENDORSEMENT.new_annual_premium_cents,
                effective_date: ENDORSEMENT.effective_date,
            },
            'END-2001',
        );

        // Key order is not business content, so this is a replay and not a conflict.
        expect(first.status).toBe(201);
        expect(shuffled.status).toBe(200);
        expect(await counts(client)).toEqual(AFTER_ONE_ENDORSEMENT);
    });

    it('treats two different keys with the same payload as two endorsements', async () => {
        // The negative control. Every assertion above would still pass in an
        // implementation that deduplicated by content instead of by key; only this
        // one fails, because two genuine endorsements must both be applied.
        const first = await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        const second = await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2002');

        expect(first.status).toBe(201);
        expect(second.status).toBe(201);

        // Two endorsements and two chain events — but one document and one journal
        // entry, because the second prorates against the premium the first wrote and
        // lands on a zero delta. Same payload, different meaning: that is exactly the
        // difference between deduplicating by key and deduplicating by content.
        expect(await counts(client)).toMatchObject({
            endorsements: 2,
            billing_documents: 1,
            ledger_transactions: 1,
            ledger_entries: 2,
            policy_events: 3,
        });

        const firstDelta = (first.body.endorsement as { delta_cents: number }).delta_cents;
        const secondDelta = (second.body.endorsement as { delta_cents: number }).delta_cents;
        expect(firstDelta).toBe(12099);
        expect(secondDelta).toBe(0);
        expect(second.body.billing_document).toBeNull();
    });
});
