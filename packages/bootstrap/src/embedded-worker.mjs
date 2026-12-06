import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bootstrapDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Production runs the worker's built JavaScript (`pnpm build` or the image's
// deployed bundle). `fromSource` is only for `pnpm dev`, which runs the
// TypeScript sources through tsx watch from the monorepo checkout.
export function resolveEmbeddedWorkerLaunch({ fromSource = false } = {}) {
  const parentMonitor = pathToFileURL(path.join(bootstrapDir, 'src', 'worker-watch-parent.mjs')).href;
  const entry = fromSource ? path.join('src', 'server.ts') : path.join('dist', 'server.js');
  const candidateDirs = [
    path.resolve(bootstrapDir, '..', 'embedded-compute-worker'),
    path.resolve(bootstrapDir, '..', 'compute-worker'),
    path.join(process.cwd(), 'embedded-compute-worker'),
    path.join(process.cwd(), 'packages', 'compute-worker'),
    path.join(process.cwd(), 'compute-worker'),
  ];

  for (const workerDir of candidateDirs) {
    if (!fs.existsSync(path.join(workerDir, entry))) continue;
    return {
      cmd: process.execPath,
      args: fromSource ? [
        '--import', parentMonitor,
        createRequire(path.join(workerDir, 'package.json')).resolve('tsx/cli'),
        'watch',
        '--clear-screen=false',
        // Include thread entrypoints and assets as well as imported modules.
        // Watch shared workspace sources directly, outside node_modules symlinks.
        '--include', 'src/**/*',
        '--include', '../tts/src/**/*',
        '--include', '../runtime-config/src/**/*',
        '--import', parentMonitor,
        entry,
      ] : ['--enable-source-maps', entry],
      cwd: workerDir,
    };
  }

  throw new Error(
    `Could not find the embedded compute worker entry ${entry}. `
    + (fromSource
      ? 'Keep packages/compute-worker available locally.'
      : 'Run `pnpm build` (or `pnpm compute:build`) first, or include embedded-compute-worker/dist in the runtime image.'),
  );
}

// Distributed builds set FFMPEG_BIN to the pinned LGPL ffmpeg (packaging/ffmpeg).
// A source checkout has the ffmpeg-static dev dependency instead; it is never
// shipped. Returns its path, or null when it is not installed.
export function resolveDevelopmentFfmpeg(workspaceRoot) {
  try {
    const binary = createRequire(path.join(workspaceRoot, 'package.json'))('ffmpeg-static');
    return typeof binary === 'string' && fs.existsSync(binary) ? binary : null;
  } catch {
    return null;
  }
}
