import type { ReactNode } from 'react';

/**
 * Cents to a readable amount. The API sends integer cents and the UI never does
 * arithmetic on them — it splits the string, so no float touches money on this side
 * of the wire either.
 */
export function formatCents(cents: number, currency = 'USD'): string {
    const negative = cents < 0;
    const absolute = Math.abs(cents);
    const units = Math.trunc(absolute / 100).toLocaleString('en-US');
    const fraction = String(absolute % 100).padStart(2, '0');

    return `${negative ? '−' : ''}${units}.${fraction} ${currency}`;
}

export function Card({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
    return (
        <section className="rounded-lg border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-950">
            <header className="mb-4">
                <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                    {title}
                </h2>
                {subtitle && <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">{subtitle}</p>}
            </header>
            {children}
        </section>
    );
}

export function Field({ label, value, mono }: { label: string; value: ReactNode; mono?: boolean }) {
    return (
        <div>
            <dt className="text-xs uppercase tracking-wide text-zinc-500 dark:text-zinc-400">{label}</dt>
            <dd className={`mt-0.5 text-sm text-zinc-900 dark:text-zinc-100 ${mono ? 'font-mono' : ''}`}>
                {value}
            </dd>
        </div>
    );
}

const TONES = {
    ok: 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200',
    warn: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
    bad: 'bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200',
    neutral: 'bg-zinc-100 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200',
} as const;

export type Tone = keyof typeof TONES;

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
    return (
        <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${TONES[tone]}`}>{children}</span>
    );
}

export function Banner({ tone, title, children }: { tone: Tone; title: string; children?: ReactNode }) {
    return (
        <div className={`rounded-md p-3 text-sm ${TONES[tone]}`}>
            <p className="font-semibold">{title}</p>
            {children && <div className="mt-1">{children}</div>}
        </div>
    );
}

export function TextInput({
    label,
    name,
    defaultValue,
    placeholder,
    hint,
}: {
    label: string;
    name: string;
    defaultValue?: string;
    placeholder?: string;
    hint?: string;
}) {
    return (
        <label className="block">
            <span className="text-xs uppercase tracking-wide text-zinc-500 dark:text-zinc-400">{label}</span>
            <input
                name={name}
                defaultValue={defaultValue}
                placeholder={placeholder}
                className="mt-1 w-full rounded border border-zinc-300 bg-white px-2 py-1.5 font-mono text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
            {hint && <span className="mt-1 block text-xs text-zinc-500 dark:text-zinc-400">{hint}</span>}
        </label>
    );
}
