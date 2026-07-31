import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
        // The integration suites share one database and truncate between cases, so
        // two files running at once would delete each other's rows mid-assertion.
        fileParallelism: false,
    },
    resolve: {
        // Mirrors the "@/*" path in tsconfig.json. Done by hand rather than with
        // vite-tsconfig-paths: one alias is not worth another dependency.
        alias: {
            '@': fileURLToPath(new URL('./src', import.meta.url)),
        },
    },
});
