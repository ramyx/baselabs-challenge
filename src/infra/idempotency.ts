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

    return { status: 'replay', response: row.response_json };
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
