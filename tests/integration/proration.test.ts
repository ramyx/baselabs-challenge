import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { counts, migrateTestDatabase, seedSamplePolicy, testClient, truncateAll } from '../helpers/db';
import { getPolicyRequest, postEndorsementRequest } from '../helpers/http';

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

describe('proration through the HTTP layer', () => {
    it('produces the sample delta and bills it', async () => {
        const response = await postEndorsementRequest(
            'POL-1001',
            {
                effective_date: '2026-07-01',
                new_annual_premium_cents: 144000,
                reason: 'Water-shutoff discount removed',
            },
            'END-2001',
        );

        expect(response.status).toBe(201);

        // 365 day term, 184 remaining, (144000 - 120000) * 184 / 365 = 12098.63… -> 12099
        const endorsement = response.body.endorsement as Record<string, number>;
        expect(endorsement.delta_cents).toBe(12099);

        const document = response.body.billing_document as Record<string, unknown>;
        expect(document.type).toBe('endorsement_adjustment');
        expect(document.amount_cents).toBe(12099);
        expect(document.status).toBe('open');

        // Stored, not just returned: the audit has to survive the process.
        const { rows } = await client.query('SELECT old_premium_cents, new_premium_cents, delta_cents FROM endorsements');
        expect(rows[0]).toEqual({ old_premium_cents: '120000', new_premium_cents: '144000', delta_cents: '12099' });
    });

    it('issues a credit memo when the premium goes down', async () => {
        const response = await postEndorsementRequest(
            'POL-1001',
            { effective_date: '2026-07-01', new_annual_premium_cents: 96000 },
            'END-DOWN',
        );

        expect((response.body.endorsement as Record<string, number>).delta_cents).toBe(-12099);

        const document = response.body.billing_document as Record<string, unknown>;
        expect(document.type).toBe('credit_memo');
        // Magnitude on the document; the type carries the direction.
        expect(document.amount_cents).toBe(12099);

        // And the journal reverses: DR revenue, CR receivable.
        const { rows } = await client.query(
            `SELECT account, direction, amount_cents FROM ledger_entries ORDER BY entry_id`,
        );
        expect(rows).toEqual([
            { account: 'written_premium', direction: 'DR', amount_cents: '12099' },
            { account: 'premium_receivable', direction: 'CR', amount_cents: '12099' },
        ]);
    });

    it('charges the full annual difference from the first day of the term', async () => {
        const response = await postEndorsementRequest(
            'POL-1001',
            { effective_date: '2026-01-01', new_annual_premium_cents: 144000 },
            'END-FULL',
        );

        expect((response.body.endorsement as Record<string, number>).delta_cents).toBe(24000);
    });

    it('records the event but bills nothing when the delta is zero', async () => {
        const response = await postEndorsementRequest(
            'POL-1001',
            { effective_date: '2027-01-01', new_annual_premium_cents: 144000 },
            'END-ZERO',
        );

        expect(response.status).toBe(201);
        expect((response.body.endorsement as Record<string, number>).delta_cents).toBe(0);
        expect(response.body.billing_document).toBeNull();
        expect(response.body.ledger_transaction_id).toBeNull();

        const after = await counts(client);
        expect(after.endorsements).toBe(1);
        expect(after.billing_documents).toBe(0);
        expect(after.ledger_transactions).toBe(0);
        // The endorsement still happened, so the chain still records it.
        expect(after.policy_events).toBe(2);
    });

    it('prorates a second endorsement against the premium the first one wrote', async () => {
        await postEndorsementRequest(
            'POL-1001',
            { effective_date: '2026-07-01', new_annual_premium_cents: 144000 },
            'END-2001',
        );

        const second = await postEndorsementRequest(
            'POL-1001',
            { effective_date: '2026-12-01', new_annual_premium_cents: 150000 },
            'END-2002',
        );

        const endorsement = second.body.endorsement as Record<string, number>;
        // Against 144000, not 120000: (150000 - 144000) * 31 / 365 = 509.58… -> 510
        expect(endorsement.old_premium_cents).toBe(144000);
        expect(endorsement.delta_cents).toBe(510);

        const view = await getPolicyRequest('POL-1001');
        expect(view.body.annual_premium_cents).toBe(150000);
        expect(view.body.open_balance_cents).toBe(12609);
    });

    it('refuses an endorsement on a cancelled policy', async () => {
        await client.query(`UPDATE policies SET status = 'cancelled' WHERE policy_id = 'POL-1001'`);

        const response = await postEndorsementRequest(
            'POL-1001',
            { effective_date: '2026-07-01', new_annual_premium_cents: 144000 },
            'END-CANCELLED',
        );

        expect(response.status).toBe(422);
        expect(response.body.error).toBe('policy_not_active');
        expect((await counts(client)).endorsements).toBe(0);
    });
});
