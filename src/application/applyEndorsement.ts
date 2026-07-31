import { endorsementJournal } from '@/domain/accounts';
import { canonicalise } from '@/domain/hashChain';
import { centsToJson } from '@/domain/money';
import { computeDeltaCents } from '@/domain/proration';
import { withTransaction } from '@/infra/db/pool';
import { insertBillingDocument } from '@/infra/db/repositories/billingRepo';
import { insertEndorsement } from '@/infra/db/repositories/endorsementRepo';
import { appendEvent, findChainTip } from '@/infra/db/repositories/eventRepo';
import { insertJournal } from '@/infra/db/repositories/ledgerRepo';
import { findPolicyForUpdate, updatePremium } from '@/infra/db/repositories/policyRepo';
import { claimKey, completeClaim, requestHash } from '@/infra/idempotency';
import { BusinessRuleError, ConflictError, NotFoundError } from './errors';

export type ApplyEndorsementCommand = {
    policyId: string;
    idempotencyKey: string;
    effectiveDate: string;
    newAnnualPremiumCents: bigint;
    reason: string | null;
};

export type ApplyEndorsementResult = {
    replayed: boolean;
    body: Record<string, unknown>;
};

/**
 * Sorted key order on both paths, so a replay serialises to the same bytes as the
 * original. Postgres reorders JSONB keys on the way in, so the snapshot read back
 * from idempotency_keys would otherwise stringify differently while holding
 * identical facts.
 */
function canonicalBody(value: unknown): Record<string, unknown> {
    return JSON.parse(canonicalise(value)) as Record<string, unknown>;
}

export async function applyEndorsement(
    command: ApplyEndorsementCommand,
): Promise<ApplyEndorsementResult> {
    // What the idempotency key is a key *for*: the business content of the request,
    // canonicalised, so a client that reorders its JSON keys still replays.
    const hash = requestHash({
        policy_id: command.policyId,
        effective_date: command.effectiveDate,
        new_annual_premium_cents: command.newAnnualPremiumCents,
        reason: command.reason,
    });

    return withTransaction(async (client) => {
        const claim = await claimKey(client, 'endorsement', command.idempotencyKey, hash);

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

        // The lock. It serialises concurrent endorsements twice over: they cannot
        // read the same current premium, and cannot read the same chain tip.
        const policy = await findPolicyForUpdate(client, command.policyId);
        if (!policy) {
            throw new NotFoundError(`Policy ${command.policyId} does not exist`);
        }
        if (policy.status !== 'active') {
            throw new BusinessRuleError(
                'policy_not_active',
                `Policy ${policy.policyId} is ${policy.status}; only an active policy can be endorsed`,
            );
        }
        if (command.effectiveDate < policy.termStart || command.effectiveDate > policy.termEnd) {
            throw new BusinessRuleError(
                'effective_date_out_of_term',
                `effective_date ${command.effectiveDate} is outside the term ${policy.termStart}..${policy.termEnd}`,
            );
        }

        const deltaCents = computeDeltaCents({
            oldPremiumCents: policy.annualPremiumCents,
            newPremiumCents: command.newAnnualPremiumCents,
            termStart: policy.termStart,
            termEnd: policy.termEnd,
            effectiveDate: command.effectiveDate,
        });

        const endorsement = await insertEndorsement(client, {
            policyId: policy.policyId,
            effectiveDate: command.effectiveDate,
            oldPremiumCents: policy.annualPremiumCents,
            newPremiumCents: command.newAnnualPremiumCents,
            deltaCents,
            reason: command.reason,
            idempotencyKey: command.idempotencyKey,
        });

        // A zero delta is a real endorsement with nothing to bill: the event is
        // recorded, but no document and no zero-amount journal noise.
        let billingDocument = null;
        let transactionId: string | null = null;

        if (deltaCents !== 0n) {
            const magnitude = deltaCents < 0n ? -deltaCents : deltaCents;

            billingDocument = await insertBillingDocument(client, {
                policyId: policy.policyId,
                endorsementId: endorsement.endorsementId,
                docType: deltaCents > 0n ? 'endorsement_adjustment' : 'credit_memo',
                amountCents: magnitude,
                currency: policy.currency,
            });

            ({ transactionId } = await insertJournal(client, {
                policyId: policy.policyId,
                sourceType: 'endorsement',
                sourceId: endorsement.endorsementId,
                description: `Endorsement ${endorsement.endorsementId} effective ${command.effectiveDate}`,
                lines: endorsementJournal(deltaCents),
            }));
        }

        await updatePremium(client, policy.policyId, command.newAnnualPremiumCents);

        const tip = await findChainTip(client, policy.policyId);
        const event = await appendEvent(client, {
            policyId: policy.policyId,
            seq: (tip?.seq ?? 0) + 1,
            eventType: 'endorsement.applied',
            prevHash: tip?.eventHash ?? null,
            payload: {
                endorsement_id: endorsement.endorsementId,
                effective_date: command.effectiveDate,
                old_premium_cents: policy.annualPremiumCents,
                new_premium_cents: command.newAnnualPremiumCents,
                delta_cents: deltaCents,
                reason: command.reason,
                billing_document_id: billingDocument?.billingDocumentId ?? null,
                ledger_transaction_id: transactionId,
            },
        });

        const body = {
            policy_id: policy.policyId,
            status: policy.status,
            annual_premium_cents: centsToJson(command.newAnnualPremiumCents),
            endorsement: {
                id: endorsement.endorsementId,
                effective_date: endorsement.effectiveDate,
                old_premium_cents: centsToJson(endorsement.oldPremiumCents),
                new_premium_cents: centsToJson(endorsement.newPremiumCents),
                delta_cents: centsToJson(endorsement.deltaCents),
                reason: endorsement.reason,
            },
            billing_document: billingDocument && {
                id: billingDocument.billingDocumentId,
                type: billingDocument.docType,
                amount_cents: centsToJson(billingDocument.amountCents),
                currency: billingDocument.currency,
                status: billingDocument.status,
            },
            ledger_transaction_id: transactionId,
            policy_event: { seq: event.seq, event_hash: event.eventHash },
        };

        // Stored inside the same transaction as the work: a key can never end up
        // claimed with no answer to replay. The snapshot deliberately excludes
        // idempotency_result, which describes the delivery rather than the facts.
        await completeClaim(client, 'endorsement', command.idempotencyKey, body);

        return { replayed: false, body: canonicalBody(body) };
    });
}
