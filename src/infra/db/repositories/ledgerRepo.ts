import { assertBalanced, type JournalLine } from '@/domain/accounts';
import { parseCents } from '@/domain/money';
import type { PoolClient } from 'pg';

export type LedgerSourceType = 'endorsement' | 'payment';

export type LedgerTransaction = {
    transactionId: string;
    policyId: string;
    sourceType: LedgerSourceType;
    sourceId: string;
    description: string;
    occurredAt: string;
    lines: (JournalLine & { entryId: string })[];
};

/**
 * Writes the header and its lines. assertBalanced runs first as a fast, readable
 * failure; the deferred CONSTRAINT TRIGGER on ledger_entries is the actual
 * guarantee, and it fires at COMMIT whether or not this check was called.
 */
export async function insertJournal(
    client: PoolClient,
    input: {
        policyId: string;
        sourceType: LedgerSourceType;
        sourceId: string;
        description: string;
        lines: readonly JournalLine[];
    },
): Promise<{ transactionId: string }> {
    assertBalanced(input.lines, `${input.sourceType} ${input.sourceId}`);

    const { rows } = await client.query(
        `INSERT INTO ledger_transactions (policy_id, source_type, source_id, description)
         VALUES ($1, $2, $3, $4)
         RETURNING transaction_id`,
        [input.policyId, input.sourceType, input.sourceId, input.description],
    );

    const transactionId = rows[0].transaction_id as string;

    for (const line of input.lines) {
        await client.query(
            `INSERT INTO ledger_entries (transaction_id, account, direction, amount_cents)
             VALUES ($1, $2, $3, $4)`,
            [transactionId, line.account, line.direction, line.amountCents.toString()],
        );
    }

    return { transactionId };
}

export async function listJournal(client: PoolClient, policyId: string): Promise<LedgerTransaction[]> {
    const { rows } = await client.query(
        `SELECT t.transaction_id, t.policy_id, t.source_type, t.source_id, t.description,
                t.occurred_at, e.entry_id, e.account, e.direction, e.amount_cents
         FROM ledger_transactions t
         JOIN ledger_entries e ON e.transaction_id = t.transaction_id
         WHERE t.policy_id = $1
         ORDER BY t.occurred_at, t.transaction_id, e.entry_id`,
        [policyId],
    );

    const byTransaction = new Map<string, LedgerTransaction>();

    for (const row of rows) {
        let transaction = byTransaction.get(row.transaction_id);
        if (!transaction) {
            transaction = {
                transactionId: row.transaction_id,
                policyId: row.policy_id,
                sourceType: row.source_type,
                sourceId: row.source_id,
                description: row.description,
                occurredAt: (row.occurred_at as Date).toISOString(),
                lines: [],
            };
            byTransaction.set(row.transaction_id, transaction);
        }

        transaction.lines.push({
            entryId: String(row.entry_id),
            account: row.account,
            direction: row.direction,
            amountCents: parseCents(row.amount_cents, 'ledger_entries.amount_cents'),
        });
    }

    return [...byTransaction.values()];
}

/** Open balance straight from the ledger: premium_receivable debits minus credits. */
export async function openBalanceCents(client: PoolClient, policyId: string): Promise<bigint> {
    const { rows } = await client.query(
        `SELECT COALESCE(SUM(e.amount_cents) FILTER (WHERE e.direction = 'DR'), 0)
              - COALESCE(SUM(e.amount_cents) FILTER (WHERE e.direction = 'CR'), 0) AS balance
         FROM ledger_entries e
         JOIN ledger_transactions t ON t.transaction_id = e.transaction_id
         WHERE t.policy_id = $1 AND e.account = 'premium_receivable'`,
        [policyId],
    );

    return parseCents(rows[0].balance, 'open_balance_cents');
}
