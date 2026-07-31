import { toErrorResponse } from '@/app/api/httpErrors';
import { verifyHistory } from '@/application/verifyHistory';

export async function GET(_request: Request, { params }: { params: Promise<{ policyId: string }> }) {
    try {
        const { policyId } = await params;
        return Response.json(await verifyHistory(policyId));
    } catch (error) {
        return toErrorResponse(error);
    }
}
