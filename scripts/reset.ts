import { config } from 'dotenv';
import { Client } from 'pg';

config({ path: '.env.local', quiet: true });

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env.local first.');
    process.exit(1);
}

const client = new Client({ connectionString });

async function run() {
    console.log('Dropping schema public...');

    await client.connect();

    try {
        // Drops every table, trigger and function at once, so the next migrate run
        // starts from an empty database.
        await client.query('DROP SCHEMA public CASCADE');
        await client.query('CREATE SCHEMA public');

        console.log('Schema dropped. Run migrate to rebuild it.');
    } finally {
        await client.end();
    }
}

run().catch((err) => {
    console.error('Reset error:', err);
    process.exitCode = 1;
});
