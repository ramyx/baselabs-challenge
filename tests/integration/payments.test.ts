import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { counts, migrateTestDatabase, seedSamplePolicy, testClient, truncateAll } from '../helpers/db';
import { getPolicyRequest, postEndorsementRequest, postPaymentRequest } from '../helpers/http';

const client = testClient();

const ENDORSEMENT = {
    effective_date: '2026-07-01',
    new_annual_premium_cents: 144000,
    reason: 'Water-shutoff discount removed',
};

const USD_PAYMENT = {
    external_payment_id: 'PAY-9001',
    amount_cents: 12099,
    currency: 'USD',
    received_at: '2026-07-03T18:30:00Z',
};

const EUR_PAYMENT = {
    external_payment_id: 'PAY-9002',
    amount_cents: 5000,
    currency: 'EUR',
    received_at: '2026-07-04T10:00:00Z',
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

describe('payment ingestion', () => {
    it('rejects a wrong-currency payment with 422 and zero financial rows', async () => {
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        const before = await counts(client);

        const response = await postPaymentRequest('POL-1001', EUR_PAYMENT, 'PAY-9002');

        expect(response.status).toBe(422);
        expect(response.body.error).toBe('currency_mismatch');

        const after = await counts(client);
        expect(after.payments).toBe(before.payments);
        expect(after.allocations).toBe(before.allocations);
        expect(after.ledger_transactions).toBe(before.ledger_transactions);
        expect(after.ledger_entries).toBe(before.ledger_entries);
        expect(after.policy_events).toBe(before.policy_events);

        // The refusal is audited, outside the hash chain.
        expect(after.rejected_events).toBe(1);
        const { rows } = await client.query('SELECT external_id, reason FROM rejected_events');
        expect(rows[0].external_id).toBe('PAY-9002');
        expect(rows[0].reason).toMatch(/EUR/);
    });

    it('ignores a duplicate delivery and returns the original result', async () => {
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');

        const first = await postPaymentRequest('POL-1001', USD_PAYMENT, 'PAY-9001');
        const second = await postPaymentRequest('POL-1001', USD_PAYMENT, 'PAY-9001');

        expect(first.status).toBe(201);
        expect(second.status).toBe(200);
        expect(first.body.idempotency_result).toBe('applied');
        expect(second.body.idempotency_result).toBe('duplicate_ignored');

        const firstFacts = { ...first.body, idempotency_result: undefined };
        const secondFacts = { ...second.body, idempotency_result: undefined };
        expect(JSON.stringify(secondFacts)).toBe(JSON.stringify(firstFacts));

        const after = await counts(client);
        expect(after.payments).toBe(1);
        expect(after.ledger_transactions).toBe(2);
        expect(after.allocations).toBe(1);
    });

    it('refuses the same external payment id under a different key', async () => {
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        await postPaymentRequest('POL-1001', USD_PAYMENT, 'PAY-9001');

        const response = await postPaymentRequest('POL-1001', USD_PAYMENT, 'A-DIFFERENT-KEY');

        expect(response.status).toBe(409);
        expect(response.body.error).toBe('duplicate_external_payment_id');
        expect((await counts(client)).payments).toBe(1);
    });

    it('settles the billing document and brings the open balance to zero', async () => {
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');
        await postPaymentRequest('POL-1001', USD_PAYMENT, 'PAY-9001');

        const view = await getPolicyRequest('POL-1001');
        const documents = view.body.billing_documents as { status: string }[];

        expect(documents[0].status).toBe('paid');
        expect(view.body.open_balance_cents).toBe(0);
        expect((view.body.balance_reconciliation as { agrees: boolean }).agrees).toBe(true);
    });

    it('allocates FIFO and reports the excess instead of refunding it', async () => {
        await postEndorsementRequest('POL-1001', ENDORSEMENT, 'END-2001');

        const partial = await postPaymentRequest(
            'POL-1001',
            { ...USD_PAYMENT, external_payment_id: 'PAY-A', amount_cents: 99 },
            'PAY-A',
        );
        expect((partial.body.allocations as { document_status: string }[])[0].document_status)
            .toBe('partially_paid');

        const overpayment = await postPaymentRequest(
            'POL-1001',
            { ...USD_PAYMENT, external_payment_id: 'PAY-B', amount_cents: 20000 },
            'PAY-B',
        );
        const allocations = overpayment.body.allocations as { amount_cents: number; document_status: string }[];

        expect(allocations[0].amount_cents).toBe(12000);
        expect(allocations[0].document_status).toBe('paid');
        expect(overpayment.body.unallocated_cents).toBe(8000);

        // Credit on account: the receivable goes negative rather than being refunded.
        const view = await getPolicyRequest('POL-1001');
        expect(view.body.open_balance_cents).toBe(-8000);
        expect(view.body.suggested_action).toMatch(/credit/i);
    });
});
