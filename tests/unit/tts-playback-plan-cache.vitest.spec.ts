import { beforeEach, expect, test, vi } from 'vitest';
import { GetObjectCommand } from '@aws-sdk/client-s3';

const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/lib/server/storage/s3', () => ({
  getS3Config: () => ({ bucket: 'bucket' }),
  getS3InternalClient: () => ({ send: mocks.send }),
}));
vi.mock('@/lib/server/compute-worker/client', () => ({ getComputeWorkerClient: vi.fn() }));

import { intentionalSilenceOrdinals } from '@openreader/tts/speech-text';
import { readTtsPlaybackPlanArtifact } from '@/lib/server/tts/playback-plans';

const body = JSON.stringify({ schemaVersion: 1, storageUserId: 'u1', segments: [{ ordinal: 0, text: 'A sentence.' }] });

beforeEach(() => {
  mocks.send.mockReset().mockImplementation(async (command: GetObjectCommand) => {
    if (command.input.Key?.endsWith('.outline.json')) return { Body: { transformToString: async () => JSON.stringify({ schemaVersion: 1, storageUserId: 'u1', outline: [] }) } };
    return { Body: { transformToString: async () => body } };
  });
});

test('reads an immutable plan artifact once per object key', async () => {
  const first = await readTtsPlaybackPlanArtifact('plans/cached.json');
  const second = await readTtsPlaybackPlanArtifact('plans/cached.json');
  expect(second).toBe(first);
  expect(first.artifact.segments).toHaveLength(1);
  expect(mocks.send).toHaveBeenCalledTimes(2);
});

test('preserves optional ruby ranges for retired silence classification in a stored plan', async () => {
  mocks.send.mockResolvedValueOnce({ Body: { transformToString: async () => JSON.stringify({
    schemaVersion: 1, storageUserId: 'u1', segments: [
      { ordinal: 0, text: 'reading', rubyOmittedRanges: [[0, 7]] },
      { ordinal: 1, text: 'Legacy speech.' },
    ],
  }) } });
  const { artifact } = await readTtsPlaybackPlanArtifact('plans/ruby-retired.json');
  expect(intentionalSilenceOrdinals(artifact.segments, undefined)).toEqual(new Set([0]));
  expect(artifact.segments[1]).not.toHaveProperty('rubyOmittedRanges');
});

test('a new preparation incarnation reads the rebuilt plan at the same key', async () => {
  const key = 'plans/rebuilt.json';
  const first = await readTtsPlaybackPlanArtifact(key, 'old-operation');
  mocks.send.mockResolvedValueOnce({ Body: { transformToString: async () => JSON.stringify({ schemaVersion: 1, storageUserId: 'u1', segments: [{ ordinal: 0, text: 'A clause,' }] }) } });
  const second = await readTtsPlaybackPlanArtifact(key, 'new-operation');
  expect(first.artifact.segments[0].text).toBe('A sentence.');
  expect(second.artifact.segments[0].text).toBe('A clause,');
  expect(await readTtsPlaybackPlanArtifact(key, 'new-operation')).toBe(second);
});

test('retries a plan artifact whose read failed', async () => {
  mocks.send.mockRejectedValueOnce(new Error('unavailable'));
  await expect(readTtsPlaybackPlanArtifact('plans/flaky.json')).rejects.toThrow('unavailable');
  await expect(readTtsPlaybackPlanArtifact('plans/flaky.json')).resolves.toMatchObject({ artifact: { segments: [{ text: 'A sentence.' }] } });
  expect(mocks.send).toHaveBeenCalledTimes(3);
});

test('loads stored outline titles with the plan and rejects a foreign owner', async () => {
  const outline = [{ title: 'Introduction', depth: 0, target: { readerType: 'pdf', page: 1 } }];
  mocks.send.mockImplementation(async (command: GetObjectCommand) => ({ Body: { transformToString: async () => JSON.stringify(
    command.input.Key?.endsWith('.outline.json') ? { schemaVersion: 1, storageUserId: 'u1', outline }
      : { schemaVersion: 1, storageUserId: 'u1', segments: [] },
  ) } }));
  const result = await readTtsPlaybackPlanArtifact('plans/titled.json');
  expect(result.artifact.outline).toEqual(outline);
  expect(JSON.parse(result.body).outline).toEqual(outline);
  // Released plans without an owner header remain readable when enriched.
  mocks.send.mockResolvedValueOnce({ Body: { transformToString: async () => JSON.stringify({ schemaVersion: 1, segments: [] }) } });
  expect((await readTtsPlaybackPlanArtifact('plans/ownerless.json')).artifact.outline).toEqual(outline);
  mocks.send.mockResolvedValueOnce({ Body: { transformToString: async () => JSON.stringify({ schemaVersion: 1, storageUserId: 'u2', segments: [] }) } });
  await expect(readTtsPlaybackPlanArtifact('plans/foreign.json')).rejects.toThrow('Invalid playback outline');
});
