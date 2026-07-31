import { redirect } from 'next/navigation';

// One seeded policy, so the root is a shortcut to it rather than a picker.
export default function Home() {
    redirect('/policies/POL-1001');
}
