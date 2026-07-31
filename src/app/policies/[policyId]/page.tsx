import { PolicyDashboard } from '@/components/PolicyDashboard';

export default async function PolicyPage({ params }: { params: Promise<{ policyId: string }> }) {
    const { policyId } = await params;

    return <PolicyDashboard policyId={policyId} />;
}
