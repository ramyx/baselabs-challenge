import { GET as getLedger } from '@/app/api/policies/[policyId]/ledger/route';
import { GET as getVerify } from '@/app/api/policies/[policyId]/history/verify/route';
import { POST as postEndorsement } from '@/app/api/policies/[policyId]/endorsements/route';
import { POST as postPayment } from '@/app/api/policies/[policyId]/payments/route';
import { GET as getPolicy } from '@/app/api/policies/[policyId]/route';

/**
 * Route handlers are plain functions over Request and Response, so they can be
 * called directly. That exercises the real zod schemas, the real error mapping and
 * the real status codes without paying for a dev server on every run.
 */
export type ApiResponse<T = Record<string, unknown>> = { status: number; body: T };

async function call(
    handler: (request: Request, context: { params: Promise<{ policyId: string }> }) => Promise<Response>,
    url: string,
    policyId: string,
    init?: RequestInit,
): Promise<ApiResponse> {
    const response = await handler(new Request(url, init), { params: Promise.resolve({ policyId }) });
    return { status: response.status, body: await response.json() };
}

const base = (policyId: string) => `http://test.local/api/policies/${policyId}`;

export function postEndorsementRequest(
    policyId: string,
    body: unknown,
    idempotencyKey?: string,
): Promise<ApiResponse> {
    return call(postEndorsement, `${base(policyId)}/endorsements`, policyId, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
    });
}

export function postPaymentRequest(
    policyId: string,
    body: unknown,
    idempotencyKey?: string,
): Promise<ApiResponse> {
    return call(postPayment, `${base(policyId)}/payments`, policyId, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
    });
}

export const getPolicyRequest = (policyId: string) => call(getPolicy, base(policyId), policyId);
export const getLedgerRequest = (policyId: string) => call(getLedger, `${base(policyId)}/ledger`, policyId);
export const getVerifyRequest = (policyId: string) =>
    call(getVerify, `${base(policyId)}/history/verify`, policyId);
