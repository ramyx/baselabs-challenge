import { verifyChain } from '@/domain/hashChain';
import { withTransaction } from '@/infra/db/pool';
import { listEvents } from '@/infra/db/repositories/eventRepo';
import { findPolicy } from '@/infra/db/repositories/policyRepo';
import { NotFoundError } from './errors';

export async function verifyHistory(policyId: string): Promise<Record<string, unknown>> {
    return withTransaction(async (client) => {
        const policy = await findPolicy(client, policyId);
        if (!policy) {
            throw new NotFoundError(`Policy ${policyId} does not exist`);
        }

        // Recomputed from the stored payloads, never from a cached digest — a cached
        // one would agree with itself no matter what happened to the rows.
        const events = await listEvents(client, policyId);
        const result = verifyChain(events);

        return {
            policy_id: policy.policyId,
            valid: result.valid,
            event_count: result.eventCount,
            ...(result.brokenAtSeq === undefined ? {} : { broken_at_seq: result.brokenAtSeq }),
            ...(result.reason === undefined ? {} : { reason: result.reason }),
            events: events.map((event) => ({
                seq: event.seq,
                event_type: event.eventType,
                recorded_at: event.recordedAt,
                prev_hash: event.prevHash,
                event_hash: event.eventHash,
                payload: event.payload,
            })),
            explanation: result.valid
                ? `All ${result.eventCount} events hash to the chain they claim; nothing has been rewritten.`
                : `Verification fails at event ${result.brokenAtSeq}: ${result.reason}. Every event from that point on is suspect.`,
        };
    });
}
