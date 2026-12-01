import { afterEach, expect, test, vi } from 'vitest';


import { createClientId } from '@/lib/client/id';
import { readerIdSchema } from '../../packages/compute-worker/src/reader/presence';

afterEach(() => vi.unstubAllGlobals());

test('a reader on a plain-HTTP LAN address, without crypto.randomUUID, still gets an ID the worker accepts', () => {
  vi.stubGlobal('crypto', { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });
  const id = createClientId();
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(readerIdSchema.safeParse(id).success).toBe(true);
  expect(createClientId()).not.toBe(id);
});
