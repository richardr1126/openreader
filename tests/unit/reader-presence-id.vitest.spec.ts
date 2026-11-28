import { afterEach, expect, test, vi } from 'vitest';


import { newReaderId } from '@/contexts/ReaderAppsContext';
import { readerIdSchema } from '../../packages/compute-worker/src/reader/presence';

afterEach(() => vi.unstubAllGlobals());

test('a reader on a plain-HTTP LAN address, without crypto.randomUUID, still gets an ID the worker accepts', () => {
  vi.stubGlobal('crypto', { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });
  const id = newReaderId();
  expect(readerIdSchema.safeParse(id).success).toBe(true);
  expect(newReaderId()).not.toBe(id);
});
