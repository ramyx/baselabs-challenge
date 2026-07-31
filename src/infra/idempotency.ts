import { createHash } from 'node:crypto';
import { canonicalise } from '@/domain/hashChain';
import type { PoolClient } from 'pg';

export type IdempotencyScope = 'endorsement' | 'payment';

export function requestHash(body: unknown): string {
    return createHash('sha256').update(canonicalise(body)).digest('hex');
}

export type ClaimResult =
    | { status: 'claimed' }
    | { status: 'replay'; response: unknown }
    | { status: 'in_flight' }
    | { status: 'conflict' };

/**
 * Claims the key, or reports who already owns it.
 *
 * INSERT ... ON CONFLICT DO NOTHING first, SELECT second. Read-then-insert is a
 * race: two duplicate deliveries milliseconds apart both pass the read. Here the
 * UNIQUE constraint arbitrates, and a concurrent uncommitted insert makes this
 * INSERT wait rather than guess.
 *
 * Must run inside the same transaction as the financial work.
 */
export async function claimKey(
    client: PoolClient,
    scope: IdempotencyScope,
    key: string,
    hash: string,
): Promise<ClaimResult> {
    const claimed = await client.query(
        `INSERT INTO idempotency_keys (scope, idempotency_key, request_hash)
         VALUES ($1, $2, $3)
         ON CONFLICT (scope, idempotency_key) DO NOTHING`,
        [scope, key, hash],
    );

    if (claimed.rowCount === 1) return { status: 'claimed' };

    const existing = await client.query(
        `SELECT request_hash, status, response_json
         FROM idempotency_keys
         WHERE scope = $1 AND idempotency_key = $2`,
        [scope, key],
    );

    // The row was there a moment ago; if it is gone, the owner rolled back and the
    // key is free again. Reporting in_flight makes the client retry, which is the
    // safe answer — claiming it here would need a second round of conflict handling.
    if (existing.rowCount === 0) return { status: 'in_flight' };

    const row = existing.rows[0];

    // Hash first: a different body is a client error even while the original runs.
    if (row.request_hash !== hash) return { status: 'conflict' };
    if (row.status !== 'completed') return { status: 'in_flight' };

    // Counted inside the caller's transaction: a replay that rolls back is not a
    // delivery that happened. This is what lets the policy view report which records
    // were duplicate deliveries rather than guessing.
    await client.query(
        `UPDATE idempotency_keys SET replay_count = replay_count + 1
         WHERE scope = $1 AND idempotency_key = $2`,
        [scope, key],
    );

    return { status: 'replay', response: row.response_json };
}

/** replay_count per key, for the records the policy view is about to describe. */
export async function findReplayCounts(
    client: PoolClient,
    scope: IdempotencyScope,
    keys: readonly string[],
): Promise<Map<string, number>> {
    if (keys.length === 0) return new Map();

    const { rows } = await client.query(
        `SELECT idempotency_key, replay_count FROM idempotency_keys
         WHERE scope = $1 AND idempotency_key = ANY($2::text[])`,
        [scope, keys],
    );

    return new Map(rows.map((row) => [row.idempotency_key as string, row.replay_count as number]));
}

/**
 * Stores the response snapshot. Inside the same transaction as the work, so a key
 * can never end up claimed but unanswerable.
 */
export async function completeClaim(
    client: PoolClient,
    scope: IdempotencyScope,
    key: string,
    response: unknown,
): Promise<void> {
    await client.query(
        `UPDATE idempotency_keys
         SET status = 'completed', response_json = $3::jsonb, completed_at = now()
         WHERE scope = $1 AND idempotency_key = $2`,
        // JSON.stringify throws on bigint: amounts must already be through centsToJson.
        [scope, key, JSON.stringify(response)],
    );
}
