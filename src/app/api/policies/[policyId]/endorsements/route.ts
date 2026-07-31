import { toErrorResponse } from '@/app/api/httpErrors';
import { applyEndorsement } from '@/application/applyEndorsement';
import { BusinessRuleError } from '@/application/errors';
import { parseCents } from '@/domain/money';
import { z } from 'zod';

const bodySchema = z.object({
    effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD'),
    // Integer cents as a JSON number or a decimal string. Rejecting the float here
    // rather than in parseCents is what makes it a 422 with a field name instead of
    // a 500: a premium of 1440.55 is a client mistake, not a server fault.
    new_annual_premium_cents: z.union([
        z.number().int('expected integer cents').nonnegative(),
        z.string().regex(/^\d+$/, 'expected integer cents'),
    ]),
    reason: z.string().optional(),
    idempotency_key: z.string().min(1).optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ policyId: string }> }) {
    try {
        const { policyId } = await params;
        const input = bodySchema.parse(await request.json());

        // Header first: it is the transport-level convention, and a body field is the
        // fallback for clients that cannot set headers.
        const idempotencyKey = request.headers.get('Idempotency-Key') ?? input.idempotency_key;
        if (!idempotencyKey) {
            throw new BusinessRuleError(
                'idempotency_key_required',
                'Provide an Idempotency-Key header or an idempotency_key field',
            );
        }

        const result = await applyEndorsement({
            policyId,
            idempotencyKey,
            effectiveDate: input.effective_date,
            newAnnualPremiumCents: parseCents(input.new_annual_premium_cents, 'new_annual_premium_cents'),
            reason: input.reason ?? null,
        });

        return Response.json(
            {
                ...result.body,
                // Describes the delivery, not the facts, which is why it is added here
                // and not stored in the snapshot.
                idempotency_result: result.replayed ? 'duplicate_ignored' : 'applied',
            },
            { status: result.replayed ? 200 : 201 },
        );
    } catch (error) {
        return toErrorResponse(error);
    }
}
