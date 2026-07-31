export function parseCents(value: unknown, field = 'amount_cents'): bigint {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') {
        if (!Number.isInteger(value)) throw new Error(`${field}: expected integer cents, received ${value}`);
        if (!Number.isSafeInteger(value)) throw new Error(`${field}: ${value} is past the safe integer range and has already lost precision`);
        return BigInt(value);
    }
    if (typeof value === 'string') {
        // The regex is the validation: BigInt("") returns 0n, BigInt(" 12 ") trims,
        // BigInt("0x10") reads hex. None of those may pass as money.
        if (!/^-?\d+$/.test(value)) throw new Error(`${field}: expected a decimal integer string, received ${JSON.stringify(value)}`);
        return BigInt(value);
    }
    throw new Error(`${field}: expected bigint, number or string, received ${typeof value}`);
}

export function centsToJson(value: bigint, field = 'amount_cents'): number {
    // Number(bigint) never throws, it rounds silently — so the guard comes after.
    const asNUmber = Number(value);
    if (!Number.isSafeInteger(asNUmber)) throw new Error(`${field}: ${value} cannot be a JSON number without losing precision`);
    return asNUmber;
}
