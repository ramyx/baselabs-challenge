import { parseCents } from '@/domain/money';
import type { PoolClient } from 'pg';

export type BillingDocumentType = 'endorsement_adjustment' | 'credit_memo';
export type BillingDocumentStatus = 'open' | 'partially_paid' | 'paid';

export type BillingDocument = {
    billingDocumentId: string;
    policyId: string;
    endorsementId: string;
    docType: BillingDocumentType;
    amountCents: bigint;
    currency: string;
    status: BillingDocumentStatus;
    issuedAt: string;
};

const SELECT_COLUMNS = `
    billing_document_id,
    policy_id,
    endorsement_id,
    doc_type,
    amount_cents,
    currency,
    status,
    issued_at
`;

function toDocument(row: Record<string, unknown>): BillingDocument {
    return {
        billingDocumentId: row.billing_document_id as string,
        policyId: row.policy_id as string,
        endorsementId: row.endorsement_id as string,
        docType: row.doc_type as BillingDocumentType,
        amountCents: parseCents(row.amount_cents, 'billing_documents.amount_cents'),
        currency: (row.currency as string).trim(),
        status: row.status as BillingDocumentStatus,
        issuedAt: (row.issued_at as Date).toISOString(),
    };
}

export async function insertBillingDocument(
    client: PoolClient,
    input: {
        policyId: string;
        endorsementId: string;
        docType: BillingDocumentType;
        amountCents: bigint;
        currency: string;
    },
): Promise<BillingDocument> {
    const { rows } = await client.query(
        `INSERT INTO billing_documents (policy_id, endorsement_id, doc_type, amount_cents, currency)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING ${SELECT_COLUMNS}`,
        [
            input.policyId,
            input.endorsementId,
            input.docType,
            input.amountCents.toString(),
            input.currency,
        ],
    );

    return toDocument(rows[0]);
}

export async function listBillingDocuments(
    client: PoolClient,
    policyId: string,
): Promise<BillingDocument[]> {
    const { rows } = await client.query(
        `SELECT ${SELECT_COLUMNS} FROM billing_documents WHERE policy_id = $1 ORDER BY issued_at, billing_document_id`,
        [policyId],
    );

    return rows.map(toDocument);
}

/** FIFO: oldest unsettled document first, locked so two payments cannot both take it. */
export async function listOpenDocumentsForUpdate(
    client: PoolClient,
    policyId: string,
): Promise<BillingDocument[]> {
    const { rows } = await client.query(
        `SELECT ${SELECT_COLUMNS} FROM billing_documents
         WHERE policy_id = $1 AND status <> 'paid' AND doc_type = 'endorsement_adjustment'
         ORDER BY issued_at, billing_document_id
         FOR UPDATE`,
        [policyId],
    );

    return rows.map(toDocument);
}

export async function updateDocumentStatus(
    client: PoolClient,
    billingDocumentId: string,
    status: BillingDocumentStatus,
): Promise<void> {
    await client.query(
        `UPDATE billing_documents SET status = $2, updated_at = now() WHERE billing_document_id = $1`,
        [billingDocumentId, status],
    );
}
