import { parseCents } from '@/domain/money';
import type { PoolClient } from 'pg';

export type Payment = {
    paymentId: string;
    policyId: string;
    externalPaymentId: string;
    amountCents: bigint;
    currency: string;
    receivedAt: string;
    idempotencyKey: string;
};

export type PaymentAllocation = {
    billingDocumentId: string;
    amountCents: bigint;
};

const SELECT_COLUMNS = `
    payment_id,
    policy_id,
    external_payment_id,
    amount_cents,
    currency,
    received_at,
    idempotency_key
`;

function toPayment(row: Record<string, unknown>): Payment {
    return {
        paymentId: String(row.payment_id),
        policyId: row.policy_id as string,
        externalPaymentId: row.external_payment_id as string,
        amountCents: parseCents(row.amount_cents, 'payments.amount_cents'),
        currency: (row.currency as string).trim(),
        receivedAt: (row.received_at as Date).toISOString(),
        idempotencyKey: row.idempotency_key as string,
    };
}

export async function insertPayment(
    client: PoolClient,
    input: {
        policyId: string;
        externalPaymentId: string;
        amountCents: bigint;
        currency: string;
        receivedAt: string;
        idempotencyKey: string;
    },
): Promise<Payment> {
    const { rows } = await client.query(
        `INSERT INTO payments (policy_id, external_payment_id, amount_cents, currency, received_at, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING ${SELECT_COLUMNS}`,
        [
            input.policyId,
            input.externalPaymentId,
            input.amountCents.toString(),
            input.currency,
            input.receivedAt,
            input.idempotencyKey,
        ],
    );

    return toPayment(rows[0]);
}

export async function findPaymentByExternalId(
    client: PoolClient,
    policyId: string,
    externalPaymentId: string,
): Promise<Payment | null> {
    const { rows } = await client.query(
        `SELECT ${SELECT_COLUMNS} FROM payments WHERE policy_id = $1 AND external_payment_id = $2`,
        [policyId, externalPaymentId],
    );

    return rows.length === 0 ? null : toPayment(rows[0]);
}

export async function listPayments(client: PoolClient, policyId: string): Promise<Payment[]> {
    const { rows } = await client.query(
        `SELECT ${SELECT_COLUMNS} FROM payments WHERE policy_id = $1 ORDER BY received_at, payment_id`,
        [policyId],
    );

    return rows.map(toPayment);
}

export async function insertAllocation(
    client: PoolClient,
    input: { paymentId: string; billingDocumentId: string; amountCents: bigint },
): Promise<void> {
    await client.query(
        `INSERT INTO payment_allocations (payment_id, billing_document_id, amount_cents)
         VALUES ($1, $2, $3)`,
        [input.paymentId, input.billingDocumentId, input.amountCents.toString()],
    );
}

/** How much of a document is already settled, so FIFO knows what is left to cover. */
export async function allocatedCentsByDocument(
    client: PoolClient,
    policyId: string,
): Promise<Map<string, bigint>> {
    const { rows } = await client.query(
        `SELECT a.billing_document_id, SUM(a.amount_cents) AS allocated
         FROM payment_allocations a
         JOIN billing_documents d ON d.billing_document_id = a.billing_document_id
         WHERE d.policy_id = $1
         GROUP BY a.billing_document_id`,
        [policyId],
    );

    return new Map(
        rows.map((row) => [
            row.billing_document_id as string,
            parseCents(row.allocated, 'payment_allocations.amount_cents'),
        ]),
    );
}

export async function listAllocations(
    client: PoolClient,
    policyId: string,
): Promise<Map<string, PaymentAllocation[]>> {
    const { rows } = await client.query(
        `SELECT a.payment_id, a.billing_document_id, a.amount_cents
         FROM payment_allocations a
         JOIN payments p ON p.payment_id = a.payment_id
         WHERE p.policy_id = $1
         ORDER BY a.allocation_id`,
        [policyId],
    );

    const byPayment = new Map<string, PaymentAllocation[]>();

    for (const row of rows) {
        const key = String(row.payment_id);
        const list = byPayment.get(key) ?? [];
        list.push({
            billingDocumentId: row.billing_document_id as string,
            amountCents: parseCents(row.amount_cents, 'payment_allocations.amount_cents'),
        });
        byPayment.set(key, list);
    }

    return byPayment;
}
