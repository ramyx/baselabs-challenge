import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrateTestDatabase, seedSamplePolicy, testClient, truncateAll } from '../helpers/db';
import { getLedgerRequest, postEndorsementRequest, postPaymentRequest } from '../helpers/http';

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

describe('ledger', () => {
    it('writes balanced entries for an endorsement and a payment', async () => {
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

        const ledger = await getLedgerRequest('POL-1001');
        const totals = ledger.body.totals as Record<string, unknown>;
        const transactions = ledger.body.transactions as {
            source: string;
            debits_cents: number;
            credits_cents: number;
            balanced: boolean;
            entries: { account: string; direction: string; amount_cents: number }[];
        }[];

        expect(totals.balanced).toBe(true);
        expect(totals.every_transaction_balanced).toBe(true);
        expect(totals.debits_cents).toBe(24198);
        expect(totals.credits_cents).toBe(24198);

        expect(transactions.map((t) => t.source)).toEqual(['END-2001', 'PAY-9001']);
        expect(transactions[0].entries).toEqual([
            { entry_id: expect.any(String), account: 'premium_receivable', direction: 'DR', amount_cents: 12099 },
            { entry_id: expect.any(String), account: 'written_premium', direction: 'CR', amount_cents: 12099 },
        ]);
        expect(transactions[1].entries).toEqual([
            { entry_id: expect.any(String), account: 'cash', direction: 'DR', amount_cents: 12099 },
            { entry_id: expect.any(String), account: 'premium_receivable', direction: 'CR', amount_cents: 12099 },
        ]);
    });

    it('lets the database reject an unbalanced journal at COMMIT', async () => {
        // Asserting on the database, not on the code that happens to respect the rule
        // today. This bypasses the application entirely.
        await client.query('BEGIN');
        const { rows } = await client.query(
            `INSERT INTO ledger_transactions (policy_id, source_type, source_id, description)
             VALUES ('POL-1001', 'endorsement', 'END-UNBALANCED', 'deliberately wrong')
             RETURNING transaction_id`,
        );
        const transactionId = rows[0].transaction_id;

        // Both inserts succeed: the constraint is deferred, so a half-written journal
        // entry is legal right up until COMMIT.
        await expect(client.query(
            `INSERT INTO ledger_entries (transaction_id, account, direction, amount_cents)
             VALUES ($1, 'premium_receivable', 'DR', 100)`,
            [transactionId],
        )).resolves.toBeDefined();
        await expect(client.query(
            `INSERT INTO ledger_entries (transaction_id, account, direction, amount_cents)
             VALUES ($1, 'written_premium', 'CR', 90)`,
            [transactionId],
        )).resolves.toBeDefined();

        await expect(client.query('COMMIT')).rejects.toThrow(/unbalanced: debits 100, credits 90/);

        // The failed COMMIT took the header with it: no orphan transaction.
        const { rows: left } = await client.query('SELECT count(*)::int AS n FROM ledger_transactions');
        expect(left[0].n).toBe(0);
    });

    it('lets a balanced journal through the same path', async () => {
        await client.query('BEGIN');
        const { rows } = await client.query(
            `INSERT INTO ledger_transactions (policy_id, source_type, source_id, description)
             VALUES ('POL-1001', 'endorsement', 'END-BALANCED', 'correct')
             RETURNING transaction_id`,
        );
        const transactionId = rows[0].transaction_id;

        await client.query(
            `INSERT INTO ledger_entries (transaction_id, account, direction, amount_cents)
             VALUES ($1, 'premium_receivable', 'DR', 100), ($1, 'written_premium', 'CR', 100)`,
            [transactionId],
        );

        await expect(client.query('COMMIT')).resolves.toBeDefined();
        const { rows: left } = await client.query('SELECT count(*)::int AS n FROM ledger_transactions');
        expect(left[0].n).toBe(1);
    });

    it('refuses a single-sided journal entry', async () => {
        await client.query('BEGIN');
        const { rows } = await client.query(
            `INSERT INTO ledger_transactions (policy_id, source_type, source_id, description)
             VALUES ('POL-1001', 'payment', 'PAY-ONE-SIDED', 'one line only')
             RETURNING transaction_id`,
        );
        await client.query(
            `INSERT INTO ledger_entries (transaction_id, account, direction, amount_cents)
             VALUES ($1, 'cash', 'DR', 100)`,
            [rows[0].transaction_id],
        );

        await expect(client.query('COMMIT')).rejects.toThrow(/unbalanced|at least two/);
    });

    it('refuses UPDATE and DELETE on ledger rows', async () => {
        await postEndorsementRequest(
            'POL-1001',
            { effective_date: '2026-07-01', new_annual_premium_cents: 144000 },
            'END-2001',
        );

        await expect(client.query('UPDATE ledger_entries SET amount_cents = 1'))
            .rejects.toThrow(/append-only/);
        await expect(client.query('DELETE FROM ledger_transactions'))
            .rejects.toThrow(/append-only/);
    });
});
