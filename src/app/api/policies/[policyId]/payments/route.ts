import { toErrorResponse } from '@/app/api/httpErrors';
import { BusinessRuleError } from '@/application/errors';
import { recordPayment } from '@/application/recordPayment';
import { parseCents } from '@/domain/money';
import { z } from 'zod';

/**
 * Data ingestion only. The money moved somewhere else; this records that it did.
 * Nothing here accepts a card number, a bank credential or a provider token, and
 * there is no field to put one in.
 */
const bodySchema = z.object({
    external_payment_id: z.string().min(1),
    amount_cents: z.union([
        z.number().int('expected integer cents').positive(),
        z.string().regex(/^\d+$/, 'expected integer cents'),
    ]),
    currency: z.string().regex(/^[A-Z]{3}$/, 'expected a 3-letter uppercase code'),
    received_at: z.string().datetime({ offset: true }),
    idempotency_key: z.string().min(1).optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ policyId: string }> }) {
    try {
        const { policyId } = await params;
        const input = bodySchema.parse(await request.json());

        // Falls back to the external payment id: upstream systems that redeliver the
        // same payment identify it the same way every time.
        const idempotencyKey =
            request.headers.get('Idempotency-Key') ?? input.idempotency_key ?? input.external_payment_id;
        if (!idempotencyKey) {
            throw new BusinessRuleError(
                'idempotency_key_required',
                'Provide an Idempotency-Key header or an idempotency_key field',
            );
        }

        const result = await recordPayment({
            policyId,
            idempotencyKey,
            externalPaymentId: input.external_payment_id,
            amountCents: parseCents(input.amount_cents, 'amount_cents'),
            currency: input.currency,
            receivedAt: input.received_at,
        });

        return Response.json(
            {
                ...result.body,
                idempotency_result: result.replayed ? 'duplicate_ignored' : 'applied',
            },
            { status: result.replayed ? 200 : 201 },
        );
    } catch (error) {
        return toErrorResponse(error);
    }
}
