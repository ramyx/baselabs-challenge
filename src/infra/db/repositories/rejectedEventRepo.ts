import { canonicalise } from '@/domain/hashChain';
import { getPool } from '@/infra/db/pool';

export type RejectedEvent = {
    policyId: string | null;
    eventType: string;
    externalId: string | null;
    reason: string;
    payload: unknown;
    createdAt: string;
};

/**
 * Deliberately takes its own connection instead of a transaction client: a rejection
 * is recorded *after* the financial transaction has rolled back completely, so it
 * cannot share that transaction and must not be able to resurrect any of it.
 */
export async function recordRejection(input: {
    policyId: string | null;
    eventType: string;
    externalId: string | null;
    reason: string;
    payload: unknown;
}): Promise<void> {
    await getPool().query(
        `INSERT INTO rejected_events (policy_id, event_type, external_id, reason, payload)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [input.policyId, input.eventType, input.externalId, input.reason, canonicalise(input.payload)],
    );
}

export async function listRejections(policyId: string): Promise<RejectedEvent[]> {
    const { rows } = await getPool().query(
        `SELECT policy_id, event_type, external_id, reason, payload, created_at
         FROM rejected_events
         WHERE policy_id = $1
         ORDER BY created_at, rejected_event_id`,
        [policyId],
    );

    return rows.map((row) => ({
        policyId: row.policy_id as string | null,
        eventType: row.event_type as string,
        externalId: row.external_id as string | null,
        reason: row.reason as string,
        payload: row.payload,
        createdAt: (row.created_at as Date).toISOString(),
    }));
}
