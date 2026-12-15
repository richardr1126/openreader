import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { runMigrations } from '@openreader/database/migrate';

const { readClientOptions } = vi.hoisted(() => ({ readClientOptions: vi.fn() }));
vi.mock('pg', async (importOriginal) => {
  const pg = await importOriginal<typeof import('pg')>();
  return {
    ...pg,
    Pool: class {
      constructor(options: import('pg').ClientConfig) {
        // Parse options exactly as pg would, without opening any connection.
        const client = new pg.Client(options) as unknown as {
          connectionParameters: { ssl: boolean; application_name: string; connect_timeout: number | string };
        };
        const { ssl, application_name, connect_timeout } = client.connectionParameters;
        readClientOptions({ tls: ssl, application: application_name, timeout: Number(connect_timeout) });
      }
      end() {}
    },
  };
});
vi.mock('drizzle-orm/node-postgres', () => ({ drizzle: vi.fn() }));
vi.mock('drizzle-orm/node-postgres/migrator', () => ({ migrate: vi.fn() }));

test('standalone migrations give pg the env-file TLS and connection options', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'openreader-migration-env-'));
  try {
    vi.stubEnv('POSTGRES_URL', undefined);
    vi.stubEnv('PGSSLMODE', undefined);
    vi.stubEnv('PGCONNECT_TIMEOUT', undefined);
    vi.stubEnv('PGAPPNAME', 'shell-migration');
    writeFileSync(path.join(cwd, '.env.local'), 'PGSSLMODE=require\nPGAPPNAME=file-migration\n');
    writeFileSync(path.join(cwd, '.env'), 'POSTGRES_URL=postgres://migration@database.invalid/fixture\nPGSSLMODE=disable\nPGCONNECT_TIMEOUT=11\n');

    await runMigrations({ cwd });

    expect(readClientOptions).toHaveBeenCalledExactlyOnceWith({ tls: true, application: 'shell-migration', timeout: 11 });
  } finally {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
});
