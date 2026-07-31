'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge, Banner, Card, Field, TextInput, formatCents, type Tone } from './ui';

type Json = Record<string, unknown>;

type SubmitState =
    | { kind: 'idle' }
    | { kind: 'loading' }
    | { kind: 'done'; status: number; body: Json };

/**
 * The whole UI is one client component talking to the same REST endpoints a
 * reviewer would curl. Nothing is rendered from a server-side database read, so
 * what is on screen is exactly what the API returns.
 */
export function PolicyDashboard({ policyId }: { policyId: string }) {
    const [view, setView] = useState<Json | null>(null);
    const [history, setHistory] = useState<Json | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);

    // Nothing sets state before the first await: React 19 flags a synchronous
    // setState reached from an effect, and the initial load is one.
    const load = useCallback(async () => {
        try {
            const [policyResponse, historyResponse] = await Promise.all([
                fetch(`/api/policies/${policyId}`, { cache: 'no-store' }),
                fetch(`/api/policies/${policyId}/history/verify`, { cache: 'no-store' }),
            ]);
            const policyBody = await policyResponse.json();
            if (!policyResponse.ok) throw new Error(policyBody.message ?? `HTTP ${policyResponse.status}`);
            setView(policyBody);
            setHistory(await historyResponse.json());
            setLoadError(null);
        } catch (error) {
            setLoadError(error instanceof Error ? error.message : 'Request failed');
        } finally {
            setLoading(false);
        }
    }, [policyId]);

    const refresh = useCallback(() => {
        setLoading(true);
        void load();
    }, [load]);

    useEffect(() => {
        // react-hooks/set-state-in-effect guards against synchronous setState in an
        // effect. This is the asynchronous data load it explicitly is not about, and
        // the alternative — reading the database in a server component — would give
        // up the point of this UI, which is that it consumes the same REST API a
        // reviewer curls.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        void load();
    }, [load]);

    if (loading && !view) {
        return <Shell policyId={policyId}><p className="text-sm text-zinc-500">Loading policy…</p></Shell>;
    }

    if (loadError) {
        return (
            <Shell policyId={policyId}>
                <Banner tone="bad" title="Could not load the policy">
                    <p>{loadError}</p>
                    <button onClick={refresh} className="mt-2 underline">Retry</button>
                </Banner>
            </Shell>
        );
    }

    if (!view) return null;

    const currency = view.currency as string;
    const openBalance = view.open_balance_cents as number;
    const chainValid = (history?.valid ?? true) as boolean;

    return (
        <Shell policyId={policyId}>
            <div className="grid gap-4 lg:grid-cols-3">
                <div className="space-y-4 lg:col-span-2">
                    <PolicyState view={view} history={history} />
                    <Timeline view={view} history={history} />
                </div>

                <div className="space-y-4">
                    <EndorsementForm policyId={policyId} onApplied={load} />
                    <PaymentForm policyId={policyId} currency={currency} onApplied={load} />
                </div>
            </div>

            <footer className="mt-6 flex flex-wrap items-center gap-3 text-sm text-zinc-500 dark:text-zinc-400">
                <span>Open balance {formatCents(openBalance, currency)}</span>
                <span>·</span>
                <span>Chain {chainValid ? 'verified' : 'BROKEN'}</span>
                <span>·</span>
                <button onClick={refresh} className="underline">Refresh</button>
            </footer>
        </Shell>
    );
}

function Shell({ policyId, children }: { policyId: string; children: React.ReactNode }) {
    return (
        <main className="mx-auto w-full max-w-6xl flex-1 p-6 font-sans">
            <h1 className="mb-1 text-xl font-semibold text-zinc-900 dark:text-zinc-100">
                Policy Administration — {policyId}
            </h1>
            <p className="mb-5 text-sm text-zinc-500 dark:text-zinc-400">
                Operator view. Every panel below is rendered from the REST API.
            </p>
            {children}
        </main>
    );
}

function PolicyState({ view, history }: { view: Json; history: Json | null }) {
    const currency = view.currency as string;
    const reconciliation = view.balance_reconciliation as Json;
    const ledger = view.ledger as { balanced: boolean; transactions: Json[] };
    const chainValid = (history?.valid ?? true) as boolean;

    return (
        <Card title="Policy state">
            <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <Field label="Policy" value={view.policy_id as string} mono />
                <Field label="Status" value={<Badge tone={view.status === 'active' ? 'ok' : 'warn'}>{view.status as string}</Badge>} />
                <Field label="Homeowner" value={view.homeowner_id as string} mono />
                <Field label="Currency" value={currency} mono />
                <Field label="Annual premium" value={formatCents(view.annual_premium_cents as number, currency)} mono />
                <Field label="Term" value={`${view.term_start} → ${view.term_end}`} mono />
                <Field label="Open balance" value={formatCents(view.open_balance_cents as number, currency)} mono />
                <Field
                    label="History"
                    value={
                        chainValid
                            ? <Badge tone="ok">verified · {String(history?.event_count ?? '')} events</Badge>
                            : <Badge tone="bad">BROKEN at seq {String(history?.broken_at_seq ?? '?')}</Badge>
                    }
                />
            </dl>

            <div className="mt-4 space-y-2">
                <Banner tone={chainValid && ledger.balanced ? 'ok' : 'bad'} title={view.suggested_action as string}>
                    <p>{view.explanation as string}</p>
                </Banner>

                {!(reconciliation.agrees as boolean) && (
                    <Banner tone="warn" title="Ledger and billing documents disagree">
                        <p className="font-mono text-xs">
                            ledger {formatCents(reconciliation.from_ledger_cents as number, currency)} ·
                            documents {formatCents(reconciliation.from_billing_documents_cents as number, currency)}
                        </p>
                    </Banner>
                )}
            </div>
        </Card>
    );
}

function Timeline({ view, history }: { view: Json; history: Json | null }) {
    const currency = view.currency as string;
    const events = (history?.events ?? []) as { seq: number; event_type: string; event_hash: string }[];
    const documents = view.billing_documents as Json[];
    const payments = view.payments as Json[];
    const ledger = view.ledger as { balanced: boolean; transactions: Json[] };
    const rejected = view.rejected_events as Json[];

    return (
        <Card title="Timeline" subtitle="Events, documents, payments and journal entries, in the order they happened.">
            <ol className="mb-5 space-y-1.5">
                {events.map((event) => (
                    <li key={event.seq} className="flex items-center gap-3 text-sm">
                        <span className="w-6 text-right font-mono text-xs text-zinc-400">{event.seq}</span>
                        <span className="font-medium text-zinc-800 dark:text-zinc-200">{event.event_type}</span>
                        <span className="truncate font-mono text-xs text-zinc-400">{event.event_hash.slice(0, 16)}…</span>
                    </li>
                ))}
            </ol>

            <Table
                caption="Billing documents"
                head={['ID', 'Type', 'Amount', 'Allocated', 'Status']}
                rows={documents.map((document) => [
                    document.id as string,
                    document.type as string,
                    formatCents(document.amount_cents as number, currency),
                    formatCents(document.allocated_cents as number, currency),
                    <Badge key="s" tone={document.status === 'paid' ? 'ok' : 'warn'}>{document.status as string}</Badge>,
                ])}
            />

            <Table
                caption="Payments"
                head={['External ID', 'Amount', 'Received', 'Idempotency']}
                rows={payments.map((payment) => [
                    payment.external_payment_id as string,
                    formatCents(payment.amount_cents as number, payment.currency as string),
                    (payment.received_at as string).slice(0, 10),
                    <Badge key="i" tone={payment.idempotency_result === 'applied' ? 'neutral' : 'warn'}>
                        {payment.idempotency_result as string}
                    </Badge>,
                ])}
            />

            <Table
                caption={`Ledger — ${ledger.balanced ? 'balanced' : 'NOT BALANCED'}`}
                head={['Transaction', 'Source', 'Debits', 'Credits', 'Balanced']}
                rows={ledger.transactions.map((transaction) => [
                    transaction.transaction_id as string,
                    transaction.source as string,
                    formatCents(transaction.debits_cents as number, currency),
                    formatCents(transaction.credits_cents as number, currency),
                    <Badge key="b" tone={transaction.balanced ? 'ok' : 'bad'}>
                        {transaction.balanced ? 'yes' : 'no'}
                    </Badge>,
                ])}
            />

            {rejected.length > 0 && (
                <Table
                    caption="Rejected — refused input, no financial effect"
                    head={['ID', 'Type', 'Reason']}
                    rows={rejected.map((rejection) => [
                        rejection.id as string,
                        rejection.event_type as string,
                        rejection.reason as string,
                    ])}
                />
            )}
        </Card>
    );
}

function Table({ caption, head, rows }: { caption: string; head: string[]; rows: React.ReactNode[][] }) {
    return (
        <div className="mt-4">
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                {caption}
            </p>
            {rows.length === 0 ? (
                <p className="text-sm text-zinc-400">None yet.</p>
            ) : (
                <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                        <thead className="text-xs uppercase text-zinc-400">
                            <tr>{head.map((cell) => <th key={cell} className="py-1 pr-4 font-medium">{cell}</th>)}</tr>
                        </thead>
                        <tbody className="font-mono text-zinc-800 dark:text-zinc-200">
                            {rows.map((row, index) => (
                                <tr key={index} className="border-t border-zinc-100 dark:border-zinc-800">
                                    {row.map((cell, cellIndex) => (
                                        <td key={cellIndex} className="py-1.5 pr-4">{cell}</td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}

function EndorsementForm({ policyId, onApplied }: { policyId: string; onApplied: () => Promise<void> }) {
    const [state, setState] = useState<SubmitState>({ kind: 'idle' });

    // onSubmit rather than a form action: React 19 resets an uncontrolled form once
    // its action resolves, which would wipe the inputs the operator is comparing
    // against the response right next to them.
    async function submit(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        setState({ kind: 'loading' });
        const key = String(form.get('idempotency_key') ?? '');

        try {
            const response = await fetch(`/api/policies/${policyId}/endorsements`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'Idempotency-Key': key },
                body: JSON.stringify({
                    effective_date: String(form.get('effective_date') ?? ''),
                    new_annual_premium_cents: Number(form.get('new_annual_premium_cents')),
                    reason: String(form.get('reason') ?? '') || undefined,
                }),
            });
            setState({ kind: 'done', status: response.status, body: await response.json() });
            await onApplied();
        } catch (error) {
            setState({
                kind: 'done',
                status: 0,
                body: { message: error instanceof Error ? error.message : 'Network error' },
            });
        }
    }

    return (
        <Card title="Apply endorsement" subtitle="Submit the same key twice to see the duplicate path.">
            <form onSubmit={submit} className="space-y-3">
                <TextInput label="Idempotency key" name="idempotency_key" defaultValue="END-2001" />
                <TextInput label="Effective date" name="effective_date" defaultValue="2026-07-01" hint="YYYY-MM-DD" />
                <TextInput
                    label="New annual premium (cents)"
                    name="new_annual_premium_cents"
                    defaultValue="144000"
                    hint="Integer cents — 144000 is 1,440.00"
                />
                <TextInput label="Reason" name="reason" defaultValue="Water-shutoff discount removed" />
                <SubmitButton state={state} label="Apply endorsement" />
            </form>
            <Result state={state} />
        </Card>
    );
}

function PaymentForm({
    policyId,
    currency,
    onApplied,
}: {
    policyId: string;
    currency: string;
    onApplied: () => Promise<void>;
}) {
    const [state, setState] = useState<SubmitState>({ kind: 'idle' });

    async function submit(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        setState({ kind: 'loading' });
        const externalId = String(form.get('external_payment_id') ?? '');

        try {
            const response = await fetch(`/api/policies/${policyId}/payments`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'Idempotency-Key': externalId },
                body: JSON.stringify({
                    external_payment_id: externalId,
                    amount_cents: Number(form.get('amount_cents')),
                    currency: String(form.get('currency') ?? ''),
                    received_at: String(form.get('received_at') ?? ''),
                }),
            });
            setState({ kind: 'done', status: response.status, body: await response.json() });
            await onApplied();
        } catch (error) {
            setState({
                kind: 'done',
                status: 0,
                body: { message: error instanceof Error ? error.message : 'Network error' },
            });
        }
    }

    return (
        <Card
            title="Record received payment"
            subtitle="Money that already moved elsewhere. No card or bank details are collected, or storable."
        >
            <form onSubmit={submit} className="space-y-3">
                <TextInput label="External payment ID" name="external_payment_id" defaultValue="PAY-9001" />
                <TextInput label="Amount (cents)" name="amount_cents" defaultValue="12099" />
                <TextInput
                    label="Currency"
                    name="currency"
                    defaultValue={currency}
                    hint={`Anything other than ${currency} is rejected atomically`}
                />
                <TextInput label="Received at" name="received_at" defaultValue="2026-07-03T18:30:00Z" />
                <SubmitButton state={state} label="Record payment" />
            </form>
            <Result state={state} />
        </Card>
    );
}

function SubmitButton({ state, label }: { state: SubmitState; label: string }) {
    return (
        <button
            type="submit"
            disabled={state.kind === 'loading'}
            className="w-full rounded bg-zinc-900 px-3 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
        >
            {state.kind === 'loading' ? 'Submitting…' : label}
        </button>
    );
}

/**
 * The four states the brief asks for, plus the two the video needs to show: a
 * duplicate that changed nothing, and a rejection that rolled everything back.
 */
function Result({ state }: { state: SubmitState }) {
    if (state.kind === 'idle') return null;
    if (state.kind === 'loading') {
        return <div className="mt-3 text-sm text-zinc-500">Submitting…</div>;
    }

    const { status, body } = state;
    const details = body.details as { path: string; message: string }[] | undefined;

    const tone: Tone = status === 201 ? 'ok' : status === 200 ? 'warn' : 'bad';
    // Both are 422, and they are not the same event: invalid input never reached the
    // database, while a business rejection opened a transaction and rolled it back.
    const title =
        status === 201 ? 'Applied' :
        status === 200 ? 'Duplicate ignored — nothing changed' :
        status === 409 ? 'Conflict — the request was refused' :
        status === 422 && body.error === 'validation_failed' ? 'Invalid input — nothing was sent to the database' :
        status === 422 ? 'Rejected by a business rule — the transaction rolled back' :
        status === 404 ? 'Not found' :
        status === 0 ? 'Network error' :
        'Server error — the transaction rolled back';

    return (
        <div className="mt-3 space-y-2">
            <Banner tone={tone} title={`${status || '—'} · ${title}`}>
                {status === 200 && (
                    <p>
                        This delivery matched an earlier one. The original response is shown below and no new
                        endorsement, document, journal entry or event was created.
                    </p>
                )}
                {body.message !== undefined && <p>{String(body.message)}</p>}
                {details && (
                    <ul className="mt-1 list-inside list-disc">
                        {details.map((detail) => (
                            <li key={detail.path}><span className="font-mono">{detail.path}</span>: {detail.message}</li>
                        ))}
                    </ul>
                )}
            </Banner>
            <details>
                <summary className="cursor-pointer text-xs text-zinc-500">Raw response</summary>
                <pre className="mt-1 overflow-x-auto rounded bg-zinc-100 p-2 text-xs dark:bg-zinc-900">
                    {JSON.stringify(body, null, 2)}
                </pre>
            </details>
        </div>
    );
}
