import { toErrorResponse } from '@/app/api/httpErrors';
import { getLedgerView } from '@/application/getLedgerView';

export async function GET(_request: Request, { params }: { params: Promise<{ policyId: string }> }) {
    try {
        const { policyId } = await params;
        return Response.json(await getLedgerView(policyId));
    } catch (error) {
        return toErrorResponse(error);
    }
}
