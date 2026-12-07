import assert from 'node:assert/strict';
import test from 'node:test';
import { MANUAL_UPDATE_MARKER, manualUpdateAvailable } from '../src/manual-update.mjs';

test('the manual notice is enabled by the explicit 5.7 release marker', async () => {
  const enabled = await manualUpdateAvailable(async (url, options) => {
    assert.equal(url, MANUAL_UPDATE_MARKER);
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json({ version: '5.7.0', manual: true });
  });
  assert.equal(enabled, true);
});

test('no notice for an unpublished marker, invalid data, or offline', async () => {
  const inactive = [
    () => new Response('Not found', { status: 404 }),
    () => new Response('<html>'),
    () => Response.json({ version: '5.7.0', manual: false }),
    () => Response.json({ version: '5.6.1', manual: true }),
    () => { throw new Error('Offline'); },
  ];
  for (const load of inactive) assert.equal(await manualUpdateAvailable(load), false);
});
