import { describe, expect, it } from 'vitest';
import { canonicalise, eventHash, verifyChain, type ChainEvent } from '@/domain/hashChain';

function chainOf(payloads: readonly unknown[]): ChainEvent[] {
    const events: ChainEvent[] = [];
    let prevHash: string | null = null;

    for (const [index, payload] of payloads.entries()) {
        const hash = eventHash(prevHash, payload);
        events.push({ seq: index + 1, payload, prevHash, eventHash: hash });
        prevHash = hash;
    }

    return events;
}

describe('canonicalise', () => {
    it('does not depend on key insertion order, at any depth', () => {
        const a = { policy_id: 'POL-1001', amounts: { delta_cents: 12099n, old_cents: 120000n } };
        const b = { amounts: { old_cents: 120000n, delta_cents: 12099n }, policy_id: 'POL-1001' };

        expect(canonicalise(a)).toBe(canonicalise(b));
        expect(canonicalise(a)).toBe('{"amounts":{"delta_cents":12099,"old_cents":120000},"policy_id":"POL-1001"}');
    });

    it('preserves array order, which is meaningful', () => {
        expect(canonicalise([1, 2])).not.toBe(canonicalise([2, 1]));
    });

    it('refuses values with no canonical form', () => {
        expect(() => canonicalise({ a: undefined })).toThrow(/undefined/);
        expect(() => canonicalise({ a: 1.5 })).toThrow(/safe integer/);
        expect(() => canonicalise({ a: Number.NaN })).toThrow(/safe integer/);
    });
});

describe('eventHash', () => {
    it('changes when a single cent changes', () => {
        const before = eventHash(null, { delta_cents: 12099n });
        const after = eventHash(null, { delta_cents: 12100n });

        expect(after).not.toBe(before);
    });

    it('changes when the parent changes, with an identical payload', () => {
        const payload = { delta_cents: 12099n };

        expect(eventHash('aaaa', payload)).not.toBe(eventHash('bbbb', payload));
    });

    it('separates prev_hash from payload, so no two pairs collide', () => {
        // Without the "\n" delimiter both of these would digest the same bytes.
        expect(eventHash('ab', 'c')).not.toBe(eventHash('a', 'bc'));
    });

    it('is stable across runs', () => {
        expect(eventHash(null, { policy_id: 'POL-1001' }))
            .toBe(eventHash(null, { policy_id: 'POL-1001' }));
    });
});

describe('verifyChain', () => {
    const payloads = [
        { event: 'policy.created', annual_premium_cents: 120000n },
        { event: 'endorsement.applied', delta_cents: 12099n },
        { event: 'payment.recorded', amount_cents: 12099n },
    ];

    it('verifies a chain of three', () => {
        expect(verifyChain(chainOf(payloads))).toEqual({ valid: true, eventCount: 3 });
    });

    it('accepts an empty chain', () => {
        expect(verifyChain([])).toEqual({ valid: true, eventCount: 0 });
    });

    it('breaks at the tampered seq, not at the first or last event', () => {
        const chain = chainOf(payloads);
        chain[1] = { ...chain[1], payload: { event: 'endorsement.applied', delta_cents: 99999n } };

        const result = verifyChain(chain);

        expect(result.valid).toBe(false);
        expect(result.brokenAtSeq).toBe(2);
    });

    it('detects a rewritten hash whose payload was left alone', () => {
        const chain = chainOf(payloads);
        chain[2] = { ...chain[2], eventHash: 'f'.repeat(64) };

        expect(verifyChain(chain).brokenAtSeq).toBe(3);
    });

    it('detects a removed event through the seq gap', () => {
        const chain = chainOf(payloads);

        expect(verifyChain([chain[0], chain[2]]).brokenAtSeq).toBe(3);
    });

    it('sorts by seq before verifying, so delivery order does not matter', () => {
        const chain = chainOf(payloads);

        expect(verifyChain([chain[2], chain[0], chain[1]]).valid).toBe(true);
    });
});
