import { createHash } from 'node:crypto';

export type ChainEvent = {
    seq: number;
    payload: unknown;
    prevHash: string | null;
    eventHash: string;
};

export type ChainVerification = {
    valid: boolean;
    eventCount: number;
    brokenAtSeq?: number;
    reason?: string;
};

/**
 * Canonical JSON: object keys sorted recursively, no whitespace, no insertion-order
 * dependence. Two logically identical payloads must serialise to identical bytes, or
 * the same event hashes differently depending on how the object was built.
 */
export function canonicalise(value: unknown): string {
    if (value === null) return 'null';

    switch (typeof value) {
        case 'string':
            // JSON.stringify owns the escaping rules; reimplementing them is how
            // two canonicalisers drift apart.
            return JSON.stringify(value);
        case 'boolean':
            return value ? 'true' : 'false';
        case 'bigint':
            return value.toString();
        case 'number':
            // Floats have no canonical decimal form, and money never reaches here as
            // one. Rejecting is safer than picking a formatting rule.
            if (!Number.isSafeInteger(value)) {
                throw new Error(`canonicalise: ${value} is not a safe integer; money must arrive as bigint`);
            }
            return value.toString();
        case 'undefined':
            throw new Error('canonicalise: undefined has no canonical form');
        case 'function':
        case 'symbol':
            throw new Error(`canonicalise: ${typeof value} cannot be part of an event payload`);
    }

    if (Array.isArray(value)) {
        return `[${value.map(canonicalise).join(',')}]`;
    }

    const entries = Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalise(v)}`).join(',')}}`;
}

/**
 * sha256(prev_hash | "\n" | canonical_payload), hex.
 *
 * The separator is load-bearing: concatenating without one lets two different
 * (prev, payload) pairs produce the same bytes.
 */
export function eventHash(prevHash: string | null, payload: unknown): string {
    return createHash('sha256')
        .update(`${prevHash ?? ''}\n${canonicalise(payload)}`)
        .digest('hex');
}

/**
 * Recomputes the chain in seq order. Reports the first seq that fails, because
 * "the chain is broken" without a location is not an actionable answer.
 */
export function verifyChain(events: readonly ChainEvent[]): ChainVerification {
    const ordered = [...events].sort((a, b) => a.seq - b.seq);
    let prevHash: string | null = null;

    for (const [index, event] of ordered.entries()) {
        const expectedSeq = index + 1;
        if (event.seq !== expectedSeq) {
            return {
                valid: false,
                eventCount: ordered.length,
                brokenAtSeq: event.seq,
                reason: `expected seq ${expectedSeq}, found ${event.seq}`,
            };
        }

        if (event.prevHash !== prevHash) {
            return {
                valid: false,
                eventCount: ordered.length,
                brokenAtSeq: event.seq,
                reason: 'prev_hash does not match the previous event hash',
            };
        }

        if (eventHash(prevHash, event.payload) !== event.eventHash) {
            return {
                valid: false,
                eventCount: ordered.length,
                brokenAtSeq: event.seq,
                reason: 'event_hash does not match the recomputed payload hash',
            };
        }

        prevHash = event.eventHash;
    }

    return { valid: true, eventCount: ordered.length };
}
