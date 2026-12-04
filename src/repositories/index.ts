import { requirePostgresUrl } from '../config/env.ts';
import type { AppEnv } from '../config/env.ts';
import { createMemoryRepositories } from './memory/index.ts';
import type { RepositoryConnection } from './types.ts';

export async function createRepositories(env: AppEnv): Promise<RepositoryConnection & {
  driver: AppEnv['STORAGE_DRIVER'];
}> {
  const driver = env.STORAGE_DRIVER;
  const seed = env.SEED_DEMO_DATA;

  switch (driver) {
    case 'memory':
      return {
        driver,
        repositories: createMemoryRepositories({ seed }),
        close: () => Promise.resolve(),
      };
    case 'sqlite': {
      const { createSqliteRepositories } = await import('./drizzle/sqlite.ts');
      return { driver, ...await createSqliteRepositories({ path: env.SQLITE_PATH, seed }) };
    }
    case 'postgres': {
      const { createPostgresRepositories } = await import('./drizzle/postgres.ts');
      return { driver, ...await createPostgresRepositories({ url: requirePostgresUrl(env.DATABASE_URL), seed }) };
    }
  }
}
