import { config } from 'dotenv';
import { readdir, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { Pool } from 'pg';

config({ path: resolve(process.cwd(), '.env.local') });

async function main() {
  const connectionString = process.env.MIGRATION_DATABASE_URL;
  if (!connectionString) throw new Error('MIGRATION_DATABASE_URL is required.');
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 8000 });
  const client = await pool.connect();
  try {
    const existing = await client.query(`SELECT to_regclass('public.app_users') AS users_table, to_regclass('public.schema_migrations') AS ledger`);
    if (existing.rows[0].users_table && !existing.rows[0].ledger) throw new Error('This database already has application tables but no migration ledger. Use the local adoption procedure documented in docs/backend-implementation.md.');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations(version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const folder = resolve(process.cwd(), 'db/migrations');
    const files = (await readdir(folder)).filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/i.test(name)).sort();
    for (const file of files) {
      const version = file.slice(0, 4);
      const applied = await client.query('SELECT 1 FROM schema_migrations WHERE version=$1',[version]);
      if (applied.rows[0]) continue;
      const sql = await readFile(join(folder,file),'utf8');
      process.stdout.write(`Applying ${file}\n`);
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT DO NOTHING',[version]);
    }
    process.stdout.write('Database schema is up to date.\n');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : 'Migration failed'}\n`); process.exit(1); });
