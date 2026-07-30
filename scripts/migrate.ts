import { config } from 'dotenv';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

config({ path: '.env.local', quiet: true });

// Without this check pg falls back to its own defaults and migrates whatever
// database happens to be listening, instead of failing.
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env.local first.');
    process.exit(1);
}

const MIGRATIONS_DIR = join(process.cwd(), 'migrations');

const client = new Client({ connectionString });

async function run() {
    console.log('Initiating migrate with pg...');

    await client.connect();

    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                filename TEXT PRIMARY KEY,
                applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
        `);

        const result = await client.query('SELECT filename FROM schema_migrations');
        const applied = result.rows.map((row) => row.filename);

        // The 3-digit prefix makes alphabetical order the right order.
        const files = readdirSync(MIGRATIONS_DIR)
            .filter((file) => file.endsWith('.sql'))
            .sort();

        let count = 0;

        for (const file of files) {
            if (applied.includes(file)) continue;

            const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');

            // One transaction per file: if a later migration fails, the earlier
            // ones stay applied and the run can be resumed.
            await client.query('BEGIN');
            try {
                await client.query(sql);
                // Separate query: SQL with several statements cannot take parameters.
                await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
                await client.query('COMMIT');
            } catch (err) {
                await client.query('ROLLBACK');
                console.error(`Failed on ${file}`);
                throw err;
            }

            console.log(`  applied ${file}`);
            count++;
        }

        console.log(`Migration completed! ${count} applied.`);
    } finally {
        await client.end();
    }
}

run().catch((err) => {
    console.error('Migration error:', err);
    process.exitCode = 1;
});
