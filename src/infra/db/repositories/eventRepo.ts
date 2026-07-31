import { canonicalise, eventHash, type ChainEvent } from '@/domain/hashChain';
import type { PoolClient } from 'pg';

export type PolicyEventType = 'policy.created' | 'endorsement.applied' | 'payment.recorded';

export type PolicyEvent = ChainEvent & {
    eventType: PolicyEventType;
    recordedAt: string;
};

/**
 * The chain tip. Read inside the transaction that holds the policy lock, so no two
 * writers can see the same tip and both append seq = n.
 */
export async function findChainTip(
    client: PoolClient,
    policyId: string,
): Promise<{ seq: number; eventHash: string } | null> {
    const { rows } = await client.query(
        `SELECT seq, event_hash FROM policy_events
         WHERE policy_id = $1
         ORDER BY seq DESC
         LIMIT 1`,
        [policyId],
    );

    return rows.length === 0 ? null : { seq: rows[0].seq as number, eventHash: rows[0].event_hash as string };
}

/**
 * Appends the next link. Hashing and canonicalisation happen here so that the bytes
 * that were hashed are the bytes that get stored — JSONB reorders keys on the way
 * in, and a hash over insertion order could never be recomputed from the row.
 */
export async function appendEvent(
    client: PoolClient,
    input: {
        policyId: string;
        seq: number;
        eventType: PolicyEventType;
        payload: unknown;
        prevHash: string | null;
    },
): Promise<{ seq: number; eventHash: string }> {
    const hash = eventHash(input.prevHash, input.payload);

    await client.query(
        `INSERT INTO policy_events (policy_id, seq, event_type, payload, prev_hash, event_hash)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
        [input.policyId, input.seq, input.eventType, canonicalise(input.payload), input.prevHash, hash],
    );

    return { seq: input.seq, eventHash: hash };
}

export async function listEvents(client: PoolClient, policyId: string): Promise<PolicyEvent[]> {
    const { rows } = await client.query(
        `SELECT seq, event_type, payload, prev_hash, event_hash, recorded_at
         FROM policy_events
         WHERE policy_id = $1
         ORDER BY seq`,
        [policyId],
    );

    return rows.map((row) => ({
        seq: row.seq as number,
        eventType: row.event_type as PolicyEventType,
        payload: row.payload,
        prevHash: row.prev_hash as string | null,
        eventHash: row.event_hash as string,
        recordedAt: (row.recorded_at as Date).toISOString(),
    }));
}
