import { paymentJournal } from '@/domain/accounts';
import { canonicalise } from '@/domain/hashChain';
import { centsToJson } from '@/domain/money';
import { withTransaction } from '@/infra/db/pool';
import { listOpenDocumentsForUpdate, updateDocumentStatus } from '@/infra/db/repositories/billingRepo';
import { appendEvent, findChainTip } from '@/infra/db/repositories/eventRepo';
import { insertJournal } from '@/infra/db/repositories/ledgerRepo';
import {
    allocatedCentsByDocument,
    findPaymentByExternalId,
    insertAllocation,
    insertPayment,
} from '@/infra/db/repositories/paymentRepo';
import { findPolicyForUpdate } from '@/infra/db/repositories/policyRepo';
import { recordRejection } from '@/infra/db/repositories/rejectedEventRepo';
import { claimKey, completeClaim, requestHash } from '@/infra/idempotency';
import { AppError, BusinessRuleError, ConflictError, NotFoundError } from './errors';

export type RecordPaymentCommand = {
    policyId: string;
    idempotencyKey: string;
    externalPaymentId: string;
    amountCents: bigint;
    currency: string;
    receivedAt: string;
};

export type RecordPaymentResult = {
    replayed: boolean;
    body: Record<string, unknown>;
};

function canonicalBody(value: unknown): Record<string, unknown> {
    return JSON.parse(canonicalise(value)) as Record<string, unknown>;
}

export async function recordPayment(command: RecordPaymentCommand): Promise<RecordPaymentResult> {
    try {
        return await runPayment(command);
    } catch (error) {
        // The financial transaction has already rolled back in full. Only now, on a
        // separate connection, is the refused input recorded — outside the hash
        // chain, because it is attempted input rather than a business fact.
        if (error instanceof BusinessRuleError) {
            await recordRejection({
                policyId: command.policyId,
                eventType: 'payment.received',
                externalId: command.externalPaymentId,
                reason: error.message,
                payload: {
                    external_payment_id: command.externalPaymentId,
                    amount_cents: command.amountCents,
                    currency: command.currency,
                    received_at: command.receivedAt,
                    idempotency_key: command.idempotencyKey,
                },
            });
        }
        throw error;
    }
}

async function runPayment(command: RecordPaymentCommand): Promise<RecordPaymentResult> {
    const hash = requestHash({
        policy_id: command.policyId,
        external_payment_id: command.externalPaymentId,
        amount_cents: command.amountCents,
        currency: command.currency,
        received_at: command.receivedAt,
    });

    return withTransaction(async (client) => {
        const claim = await claimKey(client, 'payment', command.idempotencyKey, hash);

        if (claim.status === 'conflict') {
            throw new ConflictError(
                'idempotency_conflict',
                `Idempotency key ${command.idempotencyKey} was already used with a different payload`,
            );
        }
        if (claim.status === 'in_flight') {
            throw new ConflictError(
                'request_in_flight',
                `Idempotency key ${command.idempotencyKey} is being processed; retry shortly`,
            );
        }
        if (claim.status === 'replay') {
            return { replayed: true, body: canonicalBody(claim.response) };
        }

        const policy = await findPolicyForUpdate(client, command.policyId);
        if (!policy) {
            throw new NotFoundError(`Policy ${command.policyId} does not exist`);
        }

        // Before any write. A payment in the wrong currency is not a partial
        // success to be reconciled later; the whole transaction goes away.
        if (command.currency !== policy.currency) {
            throw new BusinessRuleError(
                'currency_mismatch',
                `Payment currency ${command.currency} does not match policy currency ${policy.currency}`,
            );
        }

        // Independent of the idempotency key: the upstream system already used this
        // identifier, so a different key carrying it is a conflict, not a new payment.
        const existing = await findPaymentByExternalId(client, policy.policyId, command.externalPaymentId);
        if (existing) {
            throw new ConflictError(
                'duplicate_external_payment_id',
                `Payment ${command.externalPaymentId} was already recorded under a different idempotency key`,
            );
        }

        const payment = await insertPayment(client, {
            policyId: policy.policyId,
            externalPaymentId: command.externalPaymentId,
            amountCents: command.amountCents,
            currency: command.currency,
            receivedAt: command.receivedAt,
            idempotencyKey: command.idempotencyKey,
        });

        // FIFO by issue date, oldest first — deterministic and the industry default.
        // Credit memos are excluded: they are money owed to the homeowner, not a
        // charge a payment can settle.
        const openDocuments = await listOpenDocumentsForUpdate(client, policy.policyId);
        const alreadyAllocated = await allocatedCentsByDocument(client, policy.policyId);

        let unallocated = command.amountCents;
        const allocations: { billing_document_id: string; amount_cents: bigint; document_status: string }[] = [];

        for (const document of openDocuments) {
            if (unallocated === 0n) break;

            const settled = alreadyAllocated.get(document.billingDocumentId) ?? 0n;
            const outstanding = document.amountCents - settled;
            if (outstanding <= 0n) continue;

            const applied = unallocated < outstanding ? unallocated : outstanding;

            await insertAllocation(client, {
                paymentId: payment.paymentId,
                billingDocumentId: document.billingDocumentId,
                amountCents: applied,
            });

            const status = applied === outstanding ? 'paid' : 'partially_paid';
            await updateDocumentStatus(client, document.billingDocumentId, status);

            allocations.push({
                billing_document_id: document.billingDocumentId,
                amount_cents: applied,
                document_status: status,
            });

            unallocated -= applied;
        }

        // The journal covers the whole payment regardless of allocation: money that
        // arrived is cash, whether or not a document was waiting for it. Any excess
        // drives premium_receivable negative — credit on account, surfaced in the
        // policy view rather than refunded, which is out of scope.
        const { transactionId } = await insertJournal(client, {
            policyId: policy.policyId,
            sourceType: 'payment',
            sourceId: command.externalPaymentId,
            description: `Payment ${command.externalPaymentId} received ${command.receivedAt}`,
            lines: paymentJournal(command.amountCents),
        });

        const tip = await findChainTip(client, policy.policyId);
        const event = await appendEvent(client, {
            policyId: policy.policyId,
            seq: (tip?.seq ?? 0) + 1,
            eventType: 'payment.recorded',
            prevHash: tip?.eventHash ?? null,
            payload: {
                external_payment_id: command.externalPaymentId,
                amount_cents: command.amountCents,
                currency: command.currency,
                received_at: command.receivedAt,
                ledger_transaction_id: transactionId,
                allocations: allocations.map((a) => ({
                    billing_document_id: a.billing_document_id,
                    amount_cents: a.amount_cents,
                })),
                unallocated_cents: unallocated,
            },
        });

        const body = {
            policy_id: policy.policyId,
            payment: {
                external_payment_id: payment.externalPaymentId,
                amount_cents: centsToJson(payment.amountCents),
                currency: payment.currency,
                received_at: payment.receivedAt,
                status: 'applied',
            },
            allocations: allocations.map((a) => ({
                billing_document_id: a.billing_document_id,
                amount_cents: centsToJson(a.amount_cents),
                document_status: a.document_status,
            })),
            unallocated_cents: centsToJson(unallocated),
            ledger_transaction_id: transactionId,
            policy_event: { seq: event.seq, event_hash: event.eventHash },
        };

        await completeClaim(client, 'payment', command.idempotencyKey, body);

        return { replayed: false, body: canonicalBody(body) };
    });
}

export { AppError };
