import { describe, expect, it } from 'vitest';
import { assertBalanced, endorsementJournal, paymentJournal, type JournalLine } from '@/domain/accounts';

describe('assertBalanced', () => {
    it('accepts equal debit and credit totals', () => {
        expect(() => assertBalanced([
            { account: 'cash', direction: 'DR', amountCents: 12099n },
            { account: 'premium_receivable', direction: 'CR', amountCents: 12099n },
        ])).not.toThrow();
    });

    it('rejects a one cent difference', () => {
        expect(() => assertBalanced([
            { account: 'cash', direction: 'DR', amountCents: 12099n },
            { account: 'premium_receivable', direction: 'CR', amountCents: 12098n },
        ])).toThrow(/unbalanced/);
    });

    it('rejects two credits, which a signed-amount model would accept', () => {
        expect(() => assertBalanced([
            { account: 'cash', direction: 'CR', amountCents: 100n },
            { account: 'premium_receivable', direction: 'CR', amountCents: 100n },
        ])).toThrow(/unbalanced/);
    });

    it('rejects a single-sided entry', () => {
        expect(() => assertBalanced([
            { account: 'cash', direction: 'DR', amountCents: 100n },
        ])).toThrow(/at least two lines/);
    });

    it('rejects a zero or negative amount', () => {
        const lines: JournalLine[] = [
            { account: 'cash', direction: 'DR', amountCents: 0n },
            { account: 'premium_receivable', direction: 'CR', amountCents: 0n },
        ];

        expect(() => assertBalanced(lines)).toThrow(/must be positive/);
    });
});

describe('endorsementJournal', () => {
    it('debits the receivable and credits revenue on a premium increase', () => {
        expect(endorsementJournal(12099n)).toEqual([
            { account: 'premium_receivable', direction: 'DR', amountCents: 12099n },
            { account: 'written_premium', direction: 'CR', amountCents: 12099n },
        ]);
    });

    it('reverses both sides on a premium decrease, keeping the amount positive', () => {
        expect(endorsementJournal(-12099n)).toEqual([
            { account: 'written_premium', direction: 'DR', amountCents: 12099n },
            { account: 'premium_receivable', direction: 'CR', amountCents: 12099n },
        ]);
    });

    it('refuses a zero delta instead of posting an empty entry', () => {
        expect(() => endorsementJournal(0n)).toThrow(/zero delta/);
    });
});

describe('paymentJournal', () => {
    it('debits cash and credits the receivable', () => {
        expect(paymentJournal(12099n)).toEqual([
            { account: 'cash', direction: 'DR', amountCents: 12099n },
            { account: 'premium_receivable', direction: 'CR', amountCents: 12099n },
        ]);
    });

    it('refuses a non-positive amount', () => {
        expect(() => paymentJournal(0n)).toThrow(/must be positive/);
        expect(() => paymentJournal(-1n)).toThrow(/must be positive/);
    });
});
