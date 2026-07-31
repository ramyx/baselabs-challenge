import { verifyChain } from '@/domain/hashChain';
import { centsToJson } from '@/domain/money';
import { withTransaction } from '@/infra/db/pool';
import { listBillingDocuments } from '@/infra/db/repositories/billingRepo';
import { listEndorsements } from '@/infra/db/repositories/endorsementRepo';
import { listEvents } from '@/infra/db/repositories/eventRepo';
import { listJournal, openBalanceCents } from '@/infra/db/repositories/ledgerRepo';
import { allocatedCentsByDocument, listPayments } from '@/infra/db/repositories/paymentRepo';
import { findPolicy } from '@/infra/db/repositories/policyRepo';
import { listRejections } from '@/infra/db/repositories/rejectedEventRepo';
import { findReplayCounts } from '@/infra/idempotency';
import { NotFoundError } from './errors';

/** Integer-only money formatting for the human-readable summary. */
function formatCents(cents: bigint, currency: string): string {
    const negative = cents < 0n;
    const absolute = negative ? -cents : cents;
    const units = absolute / 100n;
    const fraction = (absolute % 100n).toString().padStart(2, '0');

    return `${negative ? '-' : ''}${units}.${fraction} ${currency}`;
}

function idempotencyResult(replays: Map<string, number>, key: string): 'applied' | 'duplicate_ignored' {
    return (replays.get(key) ?? 0) > 0 ? 'duplicate_ignored' : 'applied';
}

export async function getPolicyView(policyId: string): Promise<Record<string, unknown>> {
    // One transaction for the whole view. Eight independent queries could read
    // documents from before a payment and the ledger from after it, and report a
    // balance that never existed at any instant.
    return withTransaction(async (client) => {
        const policy = await findPolicy(client, policyId);
        if (!policy) {
            throw new NotFoundError(`Policy ${policyId} does not exist`);
        }

        // Sequential, not Promise.all: a single pg connection executes one query at
        // a time regardless, and issuing them concurrently on the same client is
        // deprecated. There is no parallelism to win inside one transaction.
        const endorsements = await listEndorsements(client, policyId);
        const documents = await listBillingDocuments(client, policyId);
        const payments = await listPayments(client, policyId);
        const allocated = await allocatedCentsByDocument(client, policyId);
        const journal = await listJournal(client, policyId);
        const ledgerBalance = await openBalanceCents(client, policyId);
        const events = await listEvents(client, policyId);
        const rejections = await listRejections(client, policyId);

        const endorsementReplays = await findReplayCounts(
            client, 'endorsement', endorsements.map((e) => e.idempotencyKey),
        );
        const paymentReplays = await findReplayCounts(
            client, 'payment', payments.map((p) => p.idempotencyKey),
        );

        // Second, independent reading of the same number, from the documents rather
        // than the journal. A charge adds to what is owed, a credit memo subtracts,
        // and money received beyond any document is credit on account — so the
        // identity is: receivable = outstanding charges - unallocated payments.
        // Two sources that must agree, reported rather than reconciled silently.
        const documentsOutstanding = documents.reduce((total, document) => {
            const settled = allocated.get(document.billingDocumentId) ?? 0n;
            const outstanding = document.amountCents - settled;
            if (outstanding <= 0n) return total;
            return document.docType === 'credit_memo' ? total - outstanding : total + outstanding;
        }, 0n);

        const unallocatedPayments =
            payments.reduce((total, payment) => total + payment.amountCents, 0n) -
            [...allocated.values()].reduce((total, amount) => total + amount, 0n);

        const expectedFromDocuments = documentsOutstanding - unallocatedPayments;

        const history = verifyChain(events);

        const ledgerTransactions = journal.map((transaction) => {
            const debits = transaction.lines
                .filter((line) => line.direction === 'DR')
                .reduce((sum, line) => sum + line.amountCents, 0n);
            const credits = transaction.lines
                .filter((line) => line.direction === 'CR')
                .reduce((sum, line) => sum + line.amountCents, 0n);

            return {
                transaction_id: transaction.transactionId,
                source: transaction.sourceId,
                source_type: transaction.sourceType,
                description: transaction.description,
                occurred_at: transaction.occurredAt,
                debits_cents: centsToJson(debits),
                credits_cents: centsToJson(credits),
                balanced: debits === credits,
            };
        });

        const balanced = ledgerTransactions.every((transaction) => transaction.balanced);
        const reconciled = ledgerBalance === expectedFromDocuments;

        return {
            policy_id: policy.policyId,
            homeowner_id: policy.homeownerId,
            status: policy.status,
            currency: policy.currency,
            term_start: policy.termStart,
            term_end: policy.termEnd,
            annual_premium_cents: centsToJson(policy.annualPremiumCents),

            endorsements: endorsements.map((endorsement) => {
                const document = documents.find((d) => d.endorsementId === endorsement.endorsementId);
                return {
                    id: endorsement.endorsementId,
                    effective_date: endorsement.effectiveDate,
                    old_premium_cents: centsToJson(endorsement.oldPremiumCents),
                    new_premium_cents: centsToJson(endorsement.newPremiumCents),
                    delta_cents: centsToJson(endorsement.deltaCents),
                    reason: endorsement.reason,
                    billing_document: document
                        ? {
                            id: document.billingDocumentId,
                            type: document.docType,
                            amount_cents: centsToJson(document.amountCents),
                            status: document.status,
                        }
                        : null,
                    idempotency_result: idempotencyResult(endorsementReplays, endorsement.idempotencyKey),
                };
            }),

            billing_documents: documents.map((document) => ({
                id: document.billingDocumentId,
                type: document.docType,
                amount_cents: centsToJson(document.amountCents),
                allocated_cents: centsToJson(allocated.get(document.billingDocumentId) ?? 0n),
                status: document.status,
                issued_at: document.issuedAt,
            })),

            payments: payments.map((payment) => ({
                external_payment_id: payment.externalPaymentId,
                amount_cents: centsToJson(payment.amountCents),
                currency: payment.currency,
                received_at: payment.receivedAt,
                status: 'applied',
                idempotency_result: idempotencyResult(paymentReplays, payment.idempotencyKey),
            })),

            open_balance_cents: centsToJson(ledgerBalance),
            balance_reconciliation: {
                from_ledger_cents: centsToJson(ledgerBalance),
                from_billing_documents_cents: centsToJson(expectedFromDocuments),
                outstanding_charges_cents: centsToJson(documentsOutstanding),
                unallocated_payments_cents: centsToJson(unallocatedPayments),
                agrees: reconciled,
            },

            ledger: {
                balanced,
                transactions: ledgerTransactions,
            },

            history: {
                valid: history.valid,
                event_count: history.eventCount,
                ...(history.brokenAtSeq === undefined ? {} : { broken_at_seq: history.brokenAtSeq }),
                ...(history.reason === undefined ? {} : { reason: history.reason }),
            },

            rejected_events: rejections.map((rejection) => ({
                id: rejection.externalId,
                event_type: rejection.eventType,
                reason: rejection.reason,
                rejected_at: rejection.createdAt,
            })),

            ...explain({
                policy,
                ledgerBalance,
                balanced,
                reconciled,
                history,
                rejectionCount: rejections.length,
                formatted: formatCents(ledgerBalance, policy.currency),
            }),
        };
    });
}

/**
 * The plain-English pair. Ordered by severity: a broken chain or an unbalanced
 * ledger outranks anything about money owed, because both mean the numbers below
 * them cannot be trusted.
 */
function explain(input: {
    policy: { policyId: string; status: string; currency: string };
    ledgerBalance: bigint;
    balanced: boolean;
    reconciled: boolean;
    history: { valid: boolean; eventCount: number; brokenAtSeq?: number };
    rejectionCount: number;
    formatted: string;
}): { explanation: string; suggested_action: string } {
    const { policy, ledgerBalance, balanced, reconciled, history, rejectionCount, formatted } = input;

    const parts: string[] = [
        `Policy ${policy.policyId} is ${policy.status}.`,
        ledgerBalance === 0n
            ? 'The account is settled: nothing is outstanding.'
            : ledgerBalance > 0n
                ? `The homeowner owes ${formatted}.`
                : `The account is ${formatted.replace('-', '')} in credit — more was received than was billed.`,
        history.valid
            ? `The policy history verifies across ${history.eventCount} events.`
            : `The policy history FAILS verification at event ${history.brokenAtSeq}.`,
    ];

    if (rejectionCount > 0) {
        parts.push(`${rejectionCount} incoming record was rejected and had no financial effect.`);
    }
    if (!balanced) {
        parts.push('At least one ledger transaction does not balance.');
    }
    if (!reconciled) {
        parts.push('The ledger balance and the outstanding billing documents disagree.');
    }

    const suggested = !history.valid
        ? 'Stop and investigate: the event chain no longer verifies. Do not correct records — restore and replay.'
        : !balanced || !reconciled
            ? 'Investigate before billing: the ledger and the billing documents disagree.'
            : ledgerBalance > 0n
                ? `Collect ${formatted} from the homeowner.`
                : ledgerBalance < 0n
                    ? 'Carry the credit forward against the next endorsement; refunds are out of scope.'
                    : 'No action required.';

    return { explanation: parts.join(' '), suggested_action: suggested };
}
