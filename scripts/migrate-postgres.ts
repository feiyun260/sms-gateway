import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { requirePostgresUrl } from '../src/config/env.ts';

const url = requirePostgresUrl(process.env.DATABASE_URL);
const file = new URL('../src/repositories/drizzle/migrations/0001_initial.sql', import.meta.url);
const migration = await readFile(file, 'utf8');
const client = postgres(url, { max: 1 });
try {
  await client.begin(async (tx) => {
    await tx.unsafe(migration);
  });
  console.log('PostgreSQL migration 0001_initial applied');
} finally {
  await client.end();
}
