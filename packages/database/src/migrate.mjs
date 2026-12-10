import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findWorkspaceRoot, loadEnvFiles } from '@openreader/runtime-config/env-files';
import { resolveSqliteDatabasePath } from './sqlite-path.js';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @param {{ cwd?: string, env?: Record<string, string | undefined> }} [options] */
export async function runMigrations({ cwd = process.cwd(), env } = {}) {
  const workspaceRoot = findWorkspaceRoot(cwd);
  // Bootstrap already picked its runtime environment. Do not re-read env
  // files into an explicit target, especially one intentionally using SQLite.
  if (env === undefined) {
    // pg reads libpq-style defaults such as PGSSLMODE from process.env.
    loadEnvFiles(workspaceRoot);
    env = process.env;
  }

  if (env.POSTGRES_URL?.trim()) {
    const [{ drizzle }, { migrate }, { Pool }] = await Promise.all([
      import('drizzle-orm/node-postgres'),
      import('drizzle-orm/node-postgres/migrator'),
      import('pg'),
    ]);
    const pool = new Pool({ connectionString: env.POSTGRES_URL });
    try {
      await migrate(drizzle(pool), {
        migrationsFolder: path.join(packageDir, 'migrations', 'postgres'),
      });
    } finally {
      await pool.end();
    }
    return;
  }

  const dbPath = resolveSqliteDatabasePath(workspaceRoot, env);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const [{ drizzle }, { migrate }, { default: BetterSqlite3 }] = await Promise.all([
    import('drizzle-orm/better-sqlite3'),
    import('drizzle-orm/better-sqlite3/migrator'),
    import('better-sqlite3'),
  ]);
  const sqlite = new BetterSqlite3(dbPath);
  try {
    migrate(drizzle(sqlite), {
      migrationsFolder: path.join(packageDir, 'migrations', 'sqlite'),
    });
  } finally {
    sqlite.close();
  }
}
