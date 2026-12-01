import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { appPort } from '../../desktop/src/runtime.mjs';

describe('desktop app port', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openreader-app-port-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('stores the first port and reuses it on the next launch', async () => {
    const first = await appPort(dir, { isFree: async () => true, pickFree: async () => 51234 });
    const second = await appPort(dir, { isFree: async () => true, pickFree: async () => 40000 });

    expect(first).toBe(51234);
    expect(second).toBe(51234);
  });

  test('moves to a free port, and keeps it, when the stored one is taken', async () => {
    fs.writeFileSync(path.join(dir, 'app-port'), '51234\n');

    const moved = await appPort(dir, { isFree: async (port: number) => port !== 51234, pickFree: async () => 40000, sleep: async () => {} });
    const next = await appPort(dir, { isFree: async () => true, pickFree: async () => 45000 });

    expect(moved).toBe(40000);
    expect(next).toBe(40000);
  });

  test('waits for a previous run to release the stored port', async () => {
    fs.writeFileSync(path.join(dir, 'app-port'), '51234\n');
    let checks = 0;

    const port = await appPort(dir, { isFree: async () => ++checks > 3, pickFree: async () => 40000, sleep: async () => {} });

    expect(port).toBe(51234);
    expect(fs.readFileSync(path.join(dir, 'app-port'), 'utf8')).toBe('51234\n');
  });

  test('replaces an unreadable stored port', async () => {
    fs.writeFileSync(path.join(dir, 'app-port'), 'not a port\n');

    expect(await appPort(dir, { isFree: async () => true, pickFree: async () => 40000 })).toBe(40000);
  });
});
