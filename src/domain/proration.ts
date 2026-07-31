const MS_PER_DAY = 86_400_000;

export function daysBetween(from: string, to: string): bigint {
    const [fy, fm, fd] = from.split('-').map(Number);
    const [ty, tm, td] = to.split('-').map(Number);
    const ms = Date.UTC(ty,Number(tm) - 1,td) - Date.UTC(fy,Number(fm) -1 ,fd);
    return BigInt(ms / MS_PER_DAY)
}

export function roundHalfAwayFromZero(numerator: bigint, denominator: bigint): bigint {
    if (denominator === 0n) throw new Error('roundHalfAwayFromZero: denominator is zero');

    const quotient = numerator / denominator;
    const remainder = numerator % denominator;

    const absRemainder = remainder < 0n ? -remainder : remainder;
    const absDenominator = denominator < 0n ? -denominator : denominator;

    // 2|r| >= |d| asks "did the fraction reach one half?" without building it.
    if (2n * absRemainder >= absDenominator) {
        // The direction comes from the operands, not from the quotient: -5/10
        // truncates to 0n, which carries no sign, yet must round to -1n.
        const negative = (numerator < 0n) !== (denominator < 0n);
        return quotient + (negative ? -1n : 1n);
    }

    return quotient;
}

export function computeDeltaCents(input: {
    oldPremiumCents: bigint;
    newPremiumCents: bigint;
    termStart: string;
    termEnd: string;
    effectiveDate: string;
}): bigint {
    const termDays = daysBetween(input.termStart, input.termEnd);
    const remainingDays = daysBetween(input.effectiveDate, input.termEnd);

    if (termDays <= 0n) {
        throw new Error(`computeDeltaCents: term_end ${input.termEnd} is not after term_start ${input.termStart}`);
    }
    // Defence in depth. The application rejects an out-of-term date with a 422
    // before reaching here; this makes a missed check loud instead of silently
    // prorating against a negative or over-long remaining period.
    if (remainingDays < 0n || remainingDays > termDays) {
        throw new Error(`computeDeltaCents: effective_date ${input.effectiveDate} falls outside ${input.termStart}..${input.termEnd}`);
    }

    // One division, at the very end. Dividing first would truncate to zero and
    // take the whole delta with it.
    const numerator = (input.newPremiumCents - input.oldPremiumCents) * remainingDays;
    return roundHalfAwayFromZero(numerator, termDays);
}
