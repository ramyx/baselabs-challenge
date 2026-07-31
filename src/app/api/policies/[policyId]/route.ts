import { toErrorResponse } from '@/app/api/httpErrors';
import { getPolicyView } from '@/application/getPolicyView';

export async function GET(_request: Request, { params }: { params: Promise<{ policyId: string }> }) {
    try {
        const { policyId } = await params;
        return Response.json(await getPolicyView(policyId));
    } catch (error) {
        return toErrorResponse(error);
    }
}
