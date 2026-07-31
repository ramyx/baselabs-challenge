import { parseCents } from '@/domain/money';
import type { PoolClient } from 'pg';

export type Policy = {
    policyId: string;
    homeownerId: string;
    status: string;
    termStart: string;
    termEnd: string;
    annualPremiumCents: bigint;
    currency: string;
};

// term_start::text rather than the DATE column: pg turns DATE into a local-time
// Date, so 2026-01-01 read in UTC-3 becomes 2025-12-31 once formatted back. One
// day off is one day of proration.
const SELECT_COLUMNS = `
    policy_id,
    homeowner_id,
    status,
    term_start::text AS term_start,
    term_end::text AS term_end,
    annual_premium_cents,
    currency
`;

function toPolicy(row: Record<string, unknown>): Policy {
    return {
        policyId: row.policy_id as string,
        homeownerId: row.homeowner_id as string,
        status: row.status as string,
        termStart: row.term_start as string,
        termEnd: row.term_end as string,
        // The pg boundary: BIGINT arrives as a string and is parsed explicitly.
        annualPremiumCents: parseCents(row.annual_premium_cents, 'policies.annual_premium_cents'),
        // CHAR(3) comes back space-padded when the value is shorter than 3.
        currency: (row.currency as string).trim(),
    };
}

export async function findPolicy(client: PoolClient, policyId: string): Promise<Policy | null> {
    const { rows } = await client.query(
        `SELECT ${SELECT_COLUMNS} FROM policies WHERE policy_id = $1`,
        [policyId],
    );

    return rows.length === 0 ? null : toPolicy(rows[0]);
}

/**
 * Locks the policy row until COMMIT. Load-bearing twice over: two concurrent
 * endorsements cannot read the same current premium, and cannot read the same
 * prev_hash and both write seq = n. UNIQUE (policy_id, seq) is the backstop if
 * this lock is ever missed.
 */
export async function findPolicyForUpdate(client: PoolClient, policyId: string): Promise<Policy | null> {
    const { rows } = await client.query(
        `SELECT ${SELECT_COLUMNS} FROM policies WHERE policy_id = $1 FOR UPDATE`,
        [policyId],
    );

    return rows.length === 0 ? null : toPolicy(rows[0]);
}

export async function updatePremium(
    client: PoolClient,
    policyId: string,
    premiumCents: bigint,
): Promise<void> {
    await client.query(
        `UPDATE policies SET annual_premium_cents = $2, updated_at = now() WHERE policy_id = $1`,
        // BIGINT travels as a string; a JS bigint breaks the driver.
        [policyId, premiumCents.toString()],
    );
}
