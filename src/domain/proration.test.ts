import { describe, expect, it } from 'vitest';
import { computeDeltaCents, daysBetween, roundHalfAwayFromZero } from '@/domain/proration';

const SAMPLE_TERM = { termStart: '2026-01-01', termEnd: '2027-01-01' };

describe('daysBetween', () => {
    it('counts the sample term and its remaining period', () => {
        expect(daysBetween('2026-01-01', '2027-01-01')).toBe(365n);
        expect(daysBetween('2026-07-01', '2027-01-01')).toBe(184n);
    });

    it('crosses a DST boundary without gaining or losing a day', () => {
        // US DST starts 2026-03-08. In a local-time implementation this is 30.958…
        // days, and BigInt() of that throws or truncates depending on the rounding.
        expect(daysBetween('2026-03-01', '2026-03-31')).toBe(30n);
    });

    it('counts a leap day', () => {
        expect(daysBetween('2028-02-01', '2028-03-01')).toBe(29n);
    });
});

describe('roundHalfAwayFromZero', () => {
    it('leaves an exact division alone', () => {
        expect(roundHalfAwayFromZero(10n, 5n)).toBe(2n);
    });

    it('rounds a tie away from zero in both signs', () => {
        expect(roundHalfAwayFromZero(5n, 2n)).toBe(3n);
        expect(roundHalfAwayFromZero(-5n, 2n)).toBe(-3n);
    });

    it('rounds away from zero when the quotient truncates to zero', () => {
        // The case that breaks any implementation taking its sign from the quotient:
        // 0n is not negative, but -0.5 must become -1n.
        expect(roundHalfAwayFromZero(-5n, 10n)).toBe(-1n);
        expect(roundHalfAwayFromZero(5n, 10n)).toBe(1n);
    });

    it('does not round up below the halfway point', () => {
        expect(roundHalfAwayFromZero(4n, 10n)).toBe(0n);
        expect(roundHalfAwayFromZero(-4n, 10n)).toBe(0n);
    });

    it('differs from Math.round on a negative tie', () => {
        // Math.round(-2.5) is -2: it breaks ties toward +Infinity, which loses a
        // cent every time a premium goes down.
        expect(roundHalfAwayFromZero(-5n, 2n)).toBe(-3n);
        expect(Math.round(-2.5)).toBe(-2);
    });

    it('refuses a zero denominator', () => {
        expect(() => roundHalfAwayFromZero(1n, 0n)).toThrow(/denominator is zero/);
    });
});

describe('computeDeltaCents', () => {
    it('produces the sample delta', () => {
        // (144000 - 120000) * 184 = 4_416_000; 4_416_000 / 365 = 12098.63… -> 12099
        expect(computeDeltaCents({
            ...SAMPLE_TERM,
            oldPremiumCents: 120000n,
            newPremiumCents: 144000n,
            effectiveDate: '2026-07-01',
        })).toBe(12099n);
    });

    it('mirrors the sign on a premium decrease', () => {
        expect(computeDeltaCents({
            ...SAMPLE_TERM,
            oldPremiumCents: 144000n,
            newPremiumCents: 120000n,
            effectiveDate: '2026-07-01',
        })).toBe(-12099n);
    });

    it('returns zero when the premium does not change', () => {
        expect(computeDeltaCents({
            ...SAMPLE_TERM,
            oldPremiumCents: 120000n,
            newPremiumCents: 120000n,
            effectiveDate: '2026-07-01',
        })).toBe(0n);
    });

    it('charges the full annual difference from the first day of the term', () => {
        expect(computeDeltaCents({
            ...SAMPLE_TERM,
            oldPremiumCents: 120000n,
            newPremiumCents: 144000n,
            effectiveDate: '2026-01-01',
        })).toBe(24000n);
    });

    it('charges nothing on the last day of the term', () => {
        expect(computeDeltaCents({
            ...SAMPLE_TERM,
            oldPremiumCents: 120000n,
            newPremiumCents: 144000n,
            effectiveDate: '2027-01-01',
        })).toBe(0n);
    });

    it('rejects an effective date outside the term', () => {
        expect(() => computeDeltaCents({
            ...SAMPLE_TERM,
            oldPremiumCents: 120000n,
            newPremiumCents: 144000n,
            effectiveDate: '2025-12-31',
        })).toThrow(/outside/);

        expect(() => computeDeltaCents({
            ...SAMPLE_TERM,
            oldPremiumCents: 120000n,
            newPremiumCents: 144000n,
            effectiveDate: '2027-01-02',
        })).toThrow(/outside/);
    });

    it('rejects an inverted term', () => {
        expect(() => computeDeltaCents({
            termStart: '2027-01-01',
            termEnd: '2026-01-01',
            oldPremiumCents: 120000n,
            newPremiumCents: 144000n,
            effectiveDate: '2026-07-01',
        })).toThrow(/not after/);
    });
});
