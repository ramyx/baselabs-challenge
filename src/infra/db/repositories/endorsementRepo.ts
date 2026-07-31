import { parseCents } from '@/domain/money';
import type { PoolClient } from 'pg';

export type NewEndorsement = {
    policyId: string;
    effectiveDate: string;
    oldPremiumCents: bigint;
    newPremiumCents: bigint;
    deltaCents: bigint;
    reason: string | null;
    idempotencyKey: string;
};

export type Endorsement = {
    endorsementId: string;
    policyId: string;
    effectiveDate: string;
    oldPremiumCents: bigint;
    newPremiumCents: bigint;
    deltaCents: bigint;
    reason: string | null;
    idempotencyKey: string;
};

function toEndorsement(row: Record<string, unknown>): Endorsement {
    return {
        endorsementId: row.endorsement_id as string,
        policyId: row.policy_id as string,
        effectiveDate: row.effective_date as string,
        oldPremiumCents: parseCents(row.old_premium_cents, 'endorsements.old_premium_cents'),
        newPremiumCents: parseCents(row.new_premium_cents, 'endorsements.new_premium_cents'),
        deltaCents: parseCents(row.delta_cents, 'endorsements.delta_cents'),
        reason: (row.reason as string | null) ?? null,
        idempotencyKey: row.idempotency_key as string,
    };
}

/** The endorsement_id is minted by the sequence default, so it comes back RETURNING. */
export async function insertEndorsement(
    client: PoolClient,
    input: NewEndorsement,
): Promise<Endorsement> {
    const { rows } = await client.query(
        `INSERT INTO endorsements (
             policy_id, effective_date, old_premium_cents, new_premium_cents,
             delta_cents, reason, idempotency_key
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING endorsement_id, policy_id, effective_date::text AS effective_date,
                   old_premium_cents, new_premium_cents, delta_cents, reason, idempotency_key`,
        [
            input.policyId,
            input.effectiveDate,
            input.oldPremiumCents.toString(),
            input.newPremiumCents.toString(),
            input.deltaCents.toString(),
            input.reason,
            input.idempotencyKey,
        ],
    );

    return toEndorsement(rows[0]);
}

export async function listEndorsements(client: PoolClient, policyId: string): Promise<Endorsement[]> {
    const { rows } = await client.query(
        `SELECT endorsement_id, policy_id, effective_date::text AS effective_date,
                old_premium_cents, new_premium_cents, delta_cents, reason, idempotency_key
         FROM endorsements
         WHERE policy_id = $1
         ORDER BY created_at, endorsement_id`,
        [policyId],
    );

    return rows.map(toEndorsement);
}
