export type Account = 'cash' | 'premium_receivable' | 'written_premium';
export type Direction = 'DR' | 'CR';

export type JournalLine = {
    account: Account;
    direction: Direction;
    amountCents: bigint;
};

/**
 * Amounts are positive and the sign lives in `direction`, so balanced means
 * DR total = CR total. If amounts were signed, "balanced" would mean "sums to
 * zero", which silently accepts a journal made of two credits.
 */
export function assertBalanced(lines: readonly JournalLine[], label = 'journal'): void {
    if (lines.length < 2) {
        throw new Error(`${label}: a journal entry needs at least two lines, received ${lines.length}`);
    }

    let debits = 0n;
    let credits = 0n;

    for (const line of lines) {
        if (line.amountCents <= 0n) {
            throw new Error(`${label}: ${line.account} ${line.direction} amount must be positive, received ${line.amountCents}`);
        }
        if (line.direction === 'DR') debits += line.amountCents;
        else credits += line.amountCents;
    }

    if (debits !== credits) {
        throw new Error(`${label}: unbalanced, debits ${debits} credits ${credits}`);
    }
}

/**
 * Positive delta:  DR premium_receivable / CR written_premium.
 * Negative delta:  the reverse, for the magnitude — a credit memo.
 *
 * A zero delta has no journal entry at all, so calling this with 0 is a caller bug
 * rather than a case to handle here.
 */
export function endorsementJournal(deltaCents: bigint): JournalLine[] {
    if (deltaCents === 0n) {
        throw new Error('endorsementJournal: a zero delta produces no journal entry');
    }

    const magnitude = deltaCents < 0n ? -deltaCents : deltaCents;
    const lines: JournalLine[] = deltaCents > 0n
        ? [
            { account: 'premium_receivable', direction: 'DR', amountCents: magnitude },
            { account: 'written_premium', direction: 'CR', amountCents: magnitude },
        ]
        : [
            { account: 'written_premium', direction: 'DR', amountCents: magnitude },
            { account: 'premium_receivable', direction: 'CR', amountCents: magnitude },
        ];

    assertBalanced(lines, 'endorsementJournal');
    return lines;
}

/** Payment received: DR cash / CR premium_receivable. */
export function paymentJournal(amountCents: bigint): JournalLine[] {
    if (amountCents <= 0n) {
        throw new Error(`paymentJournal: amount must be positive, received ${amountCents}`);
    }

    const lines: JournalLine[] = [
        { account: 'cash', direction: 'DR', amountCents },
        { account: 'premium_receivable', direction: 'CR', amountCents },
    ];

    assertBalanced(lines, 'paymentJournal');
    return lines;
}
