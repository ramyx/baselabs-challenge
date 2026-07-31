import { centsToJson } from '@/domain/money';
import { withTransaction } from '@/infra/db/pool';
import { listJournal, openBalanceCents } from '@/infra/db/repositories/ledgerRepo';
import { findPolicy } from '@/infra/db/repositories/policyRepo';
import { NotFoundError } from './errors';

export async function getLedgerView(policyId: string): Promise<Record<string, unknown>> {
    return withTransaction(async (client) => {
        const policy = await findPolicy(client, policyId);
        if (!policy) {
            throw new NotFoundError(`Policy ${policyId} does not exist`);
        }

        const journal = await listJournal(client, policyId);
        const receivable = await openBalanceCents(client, policyId);

        let totalDebits = 0n;
        let totalCredits = 0n;
        const byAccount = new Map<string, { debits: bigint; credits: bigint }>();

        const transactions = journal.map((transaction) => {
            let debits = 0n;
            let credits = 0n;

            for (const line of transaction.lines) {
                const account = byAccount.get(line.account) ?? { debits: 0n, credits: 0n };
                if (line.direction === 'DR') {
                    debits += line.amountCents;
                    account.debits += line.amountCents;
                } else {
                    credits += line.amountCents;
                    account.credits += line.amountCents;
                }
                byAccount.set(line.account, account);
            }

            totalDebits += debits;
            totalCredits += credits;

            return {
                transaction_id: transaction.transactionId,
                source_type: transaction.sourceType,
                source: transaction.sourceId,
                description: transaction.description,
                occurred_at: transaction.occurredAt,
                debits_cents: centsToJson(debits),
                credits_cents: centsToJson(credits),
                // Per transaction, because "the ledger balances overall" can hide two
                // journal entries that are each wrong in opposite directions.
                balanced: debits === credits,
                entries: transaction.lines.map((line) => ({
                    entry_id: line.entryId,
                    account: line.account,
                    direction: line.direction,
                    amount_cents: centsToJson(line.amountCents),
                })),
            };
        });

        return {
            policy_id: policy.policyId,
            currency: policy.currency,
            transactions,
            totals: {
                debits_cents: centsToJson(totalDebits),
                credits_cents: centsToJson(totalCredits),
                balanced: totalDebits === totalCredits,
                every_transaction_balanced: transactions.every((transaction) => transaction.balanced),
            },
            accounts: [...byAccount.entries()]
                .sort(([a], [b]) => (a < b ? -1 : 1))
                .map(([account, sums]) => ({
                    account,
                    debits_cents: centsToJson(sums.debits),
                    credits_cents: centsToJson(sums.credits),
                    balance_cents: centsToJson(sums.debits - sums.credits),
                })),
            open_balance_cents: centsToJson(receivable),
        };
    });
}
