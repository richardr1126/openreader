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

// Inherited values win, then .env.local, then .env. Treat an explicit
// API_BASE change as a boundary for the matching credential and model.
/**
 * @param {string} workspaceRoot
 * @param {Record<string, string | undefined>} [env]
 */
export function loadEnvFiles(workspaceRoot, env = process.env) {
  const layers = ['.env.local', '.env'].flatMap(file => {
    try {
      return [dotenv.parse(fs.readFileSync(path.join(workspaceRoot, file)))];
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return [];
    }
  });
  const sources = [env, ...layers];
  const endpointIndex = sources.findIndex(source => source.API_BASE !== undefined);
  const endpoint = sources[endpointIndex]?.API_BASE?.trim();
  if (endpointIndex !== -1) {
    for (const key of ['API_KEY', 'API_MODEL_NAME']) {
      const matchingSource = sources.find((source, index) =>
        source[key] !== undefined &&
        (index <= endpointIndex || source.API_BASE?.trim() === endpoint)
      );
      // Keep a later loader (including Next.js) from filling rejected values.
      env[key] = matchingSource?.[key] ?? '';
    }
  }
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer)) {
      if (!Object.hasOwn(env, key) || env[key] === undefined) env[key] = value;
    }
  }
}
