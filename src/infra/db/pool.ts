import { Pool, type PoolClient } from 'pg';

const globalForPool = globalThis as unknown as { pasPool?: Pool };

export function getPool(): Pool {
    globalForPool.pasPool ??= new Pool({ connectionString: process.env.DATABASE_URL});
    return globalForPool.pasPool;
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        // A failed ROLLBACK must not replace the error that caused it.
        try {
            await client.query('ROLLBACK');
        } catch {
            // The connection is already gone; releasing it below is all that is left.
        }
        throw err;
    } finally {
        client.release();
    }
}
