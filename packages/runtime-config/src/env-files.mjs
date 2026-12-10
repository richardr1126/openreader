import fs from 'node:fs';
import path from 'node:path';
import * as dotenv from 'dotenv';

export function findWorkspaceRoot(startDir = process.cwd()) {
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(startDir);
    dir = parent;
  }
}

// Inherited values win. dotenv keeps the first value across files by default,
// so read the more specific file first without overriding the caller.
/**
 * @param {string} workspaceRoot
 * @param {Record<string, string | undefined>} [env]
 */
export function loadEnvFiles(workspaceRoot, env = process.env) {
  const files = ['.env.local', '.env']
    .map(file => path.join(workspaceRoot, file))
    .filter(file => fs.existsSync(file));
  if (files.length) dotenv.config({ path: files, processEnv: env, override: false, quiet: true });
}
