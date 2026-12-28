import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { expect, test } from 'vitest';
import { createArtifactStorage } from '../../src/infrastructure/storage';
import {
  assertHeldPlanMatchesLayout,
  computePlaybackPlanSignature,
  PlanLayoutChangedError,
  readParsedPdfLayoutRevision,
  resolveAndPersistTtsPlaybackPlan,
} from '../../src/jobs/playback/plan';
import { ttsPlaybackPlanArtifactKey, ttsPlaybackSegmentSidecarArtifactKey } from '../../src/storage/artifact-addressing';
import { storageUserHash } from '../../src/storage/prefix-cleanup';
import { buildSegmentKey, buildSegmentKeyPrefix } from '@openreader/tts/segment-plan';
import { buildTtsPlaybackSettingsHash } from '@openreader/tts/segments';
import { playbackOutlineKey } from '@openreader/tts/chapters';

const PREFIX = 'openreader';
const DOCUMENT_ID = 'b'.repeat(64);

function memoryS3() {
  const objects = new Map<string, { body: Buffer; metadata: Record<string, string>; etag: string }>();
  let revision = 0;
  const notFound = () => Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
  const client = {
    async send(command: unknown) {
      if (command instanceof PutObjectCommand) {
        const { Key, Body, Metadata, IfMatch, IfNoneMatch } = command.input;
        const current = objects.get(Key!);
        if ((IfNoneMatch === '*' && current) || (IfMatch && current?.etag !== IfMatch)) {
          throw Object.assign(new Error('PreconditionFailed'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } });
        }
        objects.set(Key!, { body: Buffer.from(Body as Buffer), metadata: Metadata ?? {}, etag: `"${++revision}"` });
        return {};
      }
      if (command instanceof HeadObjectCommand) {
        const object = objects.get(command.input.Key!);
        if (!object) throw notFound();
        return { ETag: object.etag, Metadata: object.metadata, ContentLength: object.body.byteLength };
      }
      if (command instanceof GetObjectCommand) {
        const object = objects.get(command.input.Key!);
        if (!object) throw notFound();
        return { Body: object.body };
      }
      if (command instanceof DeleteObjectCommand) {
        objects.delete(command.input.Key!);
        return {};
      }
      if (command instanceof ListObjectsV2Command) {
        const prefix = command.input.Prefix ?? '';
        if (!command.input.Delimiter) {
          return { Contents: [...objects].filter(([key]) => key.startsWith(prefix)).map(([Key, value]) => ({ Key, Size: value.body.length })) };
        }
        const names = new Set<string>();
        for (const key of objects.keys()) {
          if (!key.startsWith(prefix)) continue;
          const remaining = key.slice(prefix.length);
          if (remaining.includes('/')) names.add(`${prefix}${remaining.split('/')[0]}/`);
        }
        return { CommonPrefixes: [...names].map(Prefix => ({ Prefix })) };
      }
      throw new Error(`unexpected command ${(command as object).constructor.name}`);
    },
  } as unknown as S3Client;
  return createArtifactStorage({ bucket: 'test', prefix: PREFIX, client });
}

function layout(text: string) {
  return {
    schemaVersion: 1,
    documentId: DOCUMENT_ID,
    parserVersion: 'test',
    parsedAt: 0,
    outline: [],
    pages: [{
      pageNumber: 1,
      width: 100,
      height: 100,
      blocks: [{ id: 'b1', kind: 'text', text, fragments: [{ page: 1, bbox: [0, 0, 1, 1], text, readingOrder: 0 }] }],
    }],
  };
}

const request = {
  sessionId: `plan:${DOCUMENT_ID}:hash`,
  userId: 'user-1',
  storageUserId: 'user-1',
  documentId: DOCUMENT_ID,
  documentVersion: 1,
  readerType: 'pdf' as const,
  settingsHash: 'hash',
  settingsJson: { voice: 'alloy', providerRef: 'p', providerType: 'openai', ttsModel: 'm', nativeSpeed: 1 },
  planning: { documentSource: { namespace: null, extent: 'document' as const } },
};

test('Force reparse gives narration a plan from the new layout and keeps the old plan', async () => {
  const storage = memoryS3();
  await storage.putParsedPdf(DOCUMENT_ID, null, layout('Edited block text.'), {
    operationId: 'first-parse', expected: null, signal: AbortSignal.timeout(1_000),
  });
  expect(await readParsedPdfLayoutRevision(storage, { documentId: DOCUMENT_ID, namespace: null }, PREFIX)).toBe('first-parse');
  const before = await resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: PREFIX });
  expect(before.plannedSegments.map((segment) => segment.text)).toEqual(['Edited block text.']);

  const revision = await storage.getParsedPdfRevision(DOCUMENT_ID, null, AbortSignal.timeout(1_000));
  await storage.putParsedPdf(DOCUMENT_ID, null, layout('Original block text.'), {
    operationId: 'reparse', expected: revision, signal: AbortSignal.timeout(1_000),
  });
  expect(await readParsedPdfLayoutRevision(storage, { documentId: DOCUMENT_ID, namespace: null }, PREFIX)).toBe('reparse');
  const after = await resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: PREFIX });
  expect(after.planObjectKey).not.toBe(before.planObjectKey);
  expect(after.plannedSegments.map((segment) => segment.text)).toEqual(['Original block text.']);

  // A session started on the old layout names it, so it keeps reading the
  // plan its audio was recorded against.
  const onOldLayout = (planObjectKey: string, layoutRevision: string | null) => ({
    ...request,
    planObjectKey,
    planning: { documentSource: { ...request.planning.documentSource, layoutRevision } },
  });
  const held = await resolveAndPersistTtsPlaybackPlan({
    request: onOldLayout(before.planObjectKey, 'first-parse'), storage, s3Prefix: PREFIX,
  });
  expect(held.plannedSegments.map((segment) => segment.text)).toEqual(['Edited block text.']);
  // A caller naming the new layout cannot pair its audio with the old plan.
  await expect(resolveAndPersistTtsPlaybackPlan({
    request: onOldLayout(before.planObjectKey, 'reparse'), storage, s3Prefix: PREFIX,
  })).rejects.toThrow('earlier PDF layout');
});

test.each(['alloy', 'echo'])('does not rebuild a lost plan while prior ordinal sidecars survive (%s)', async (voice) => {
  const storage = memoryS3();
  const text = 'Mrs Joe was prodigiously busy in getting the house ready for the festivities of the day, and Joe had been put upon the kitchen door-step to keep him out of the dust-pan an article into which his destiny always led him sooner or later, when my sister was vigorously reaping the floors of her establishment.';
  const oldFirst = text.slice(0, text.indexOf(' out of the dust-pan'));
  await storage.putParsedPdf(DOCUMENT_ID, null, layout(text), {
    operationId: 'first-parse', expected: null, signal: AbortSignal.timeout(1_000),
  });
  const settingsForVoice = (voice: string) => ({ ...request.settingsJson, providerType: 'openai' as const, language: 'en', voice });
  const segmentation = { maxBlockLength: 150, language: 'en', enforceSourceBoundaries: true, skipBlockKinds: [], isPlainText: false, namespace: null };
  const settingsHash = buildTtsPlaybackSettingsHash(settingsForVoice(voice), segmentation, 'first-parse');
  const shortRequest = { ...request, settingsHash: buildTtsPlaybackSettingsHash(settingsForVoice('alloy'), segmentation, 'first-parse'), planning: { ...request.planning, maxBlockLength: 150, enforceSourceBoundaries: true } };
  const fresh = await resolveAndPersistTtsPlaybackPlan({ request: shortRequest, storage, s3Prefix: PREFIX });
  expect(fresh.plannedSegments[0].text).toMatch(/day,$/);
  const oldKey = buildSegmentKey(buildSegmentKeyPrefix(DOCUMENT_ID, 'pdf'), oldFirst);
  const oldArtifact = { schemaVersion: 1, ...shortRequest, segments: [{ ordinal: 0, segmentKey: oldKey, text: oldFirst, locator: { readerType: 'pdf', page: 1, blockId: 'b1' } }] };
  await storage.putObject(fresh.planObjectKey, Buffer.from(JSON.stringify(oldArtifact)), 'application/json');
  const sidecarKey = ttsPlaybackSegmentSidecarArtifactKey({ ...shortRequest, settingsHash, storageUserHash: storageUserHash(request.storageUserId), prefix: PREFIX, ordinal: 0 });
  await storage.putObject(sidecarKey, Buffer.from(JSON.stringify({ ordinal: 0, segmentKey: oldKey, status: 'completed', settingsJson: settingsForVoice(voice) })), 'application/json');
  // An intact plan is still used, rather than silently invalidating cached audio.
  const intact = await resolveAndPersistTtsPlaybackPlan({ request: shortRequest, storage, s3Prefix: PREFIX });
  expect(intact.plannedSegments[0].text).toBe(oldFirst);
  const readObject = storage.readObject.bind(storage);
  storage.readObject = async (key, signal) => {
    if (key === fresh.planObjectKey) throw new Error('Temporary storage outage');
    return readObject(key, signal);
  };
  await expect(resolveAndPersistTtsPlaybackPlan({ request: shortRequest, storage, s3Prefix: PREFIX }))
    .rejects.toThrow('Temporary storage outage');
  storage.readObject = readObject;
  await storage.deleteObject(fresh.planObjectKey);
  await expect(resolveAndPersistTtsPlaybackPlan({ request: shortRequest, storage, s3Prefix: PREFIX }))
    .rejects.toThrow('Clear the document cache');
  expect(await storage.objectExists(fresh.planObjectKey)).toBe(false);
  expect(await storage.objectExists(sidecarKey)).toBe(true);
  // Even if the outline is also gone, the sidecar settings identify this plan.
  await storage.deleteObject(playbackOutlineKey(fresh.planObjectKey));
  await expect(resolveAndPersistTtsPlaybackPlan({ request: shortRequest, storage, s3Prefix: PREFIX }))
    .rejects.toMatchObject({ code: 'PLAN_CACHE_MISSING', retryable: false });
  // Different length generates a distinct plan, even though this audio exists.
  const otherRequest = { ...shortRequest, settingsHash: buildTtsPlaybackSettingsHash(settingsForVoice('alloy'), { ...segmentation, maxBlockLength: 450 }, 'first-parse'), planning: { ...shortRequest.planning, maxBlockLength: 450 } };
  const other = await resolveAndPersistTtsPlaybackPlan({ request: otherRequest, storage, s3Prefix: PREFIX });
  expect(other.plannedSegments[0].text).toBe(text);
  // An outline can have been written by an interrupted first attempt, before
  // its plan existed. Unrelated cached narration must not block recovery.
  await storage.deleteObject(other.planObjectKey);
  await expect(resolveAndPersistTtsPlaybackPlan({ request: otherRequest, storage, s3Prefix: PREFIX })).resolves.toMatchObject({ plannedSegments: other.plannedSegments });
  await storage.deleteObject(sidecarKey);
  const rebuilt = await resolveAndPersistTtsPlaybackPlan({ request: shortRequest, storage, s3Prefix: PREFIX });
  expect(rebuilt.plannedSegments[0].text).toMatch(/day,$/);
});

test('a missing plan with an unidentified legacy voice cache is not reconstructed even without an outline', async () => {
  const storage = memoryS3();
  await storage.putParsedPdf(DOCUMENT_ID, null, layout('A sentence.'), {
    operationId: 'first-parse', expected: null, signal: AbortSignal.timeout(1_000),
  });
  const original = await resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: PREFIX });
  const sidecarKey = ttsPlaybackSegmentSidecarArtifactKey({ ...request, settingsHash: 'legacy-voice', storageUserHash: storageUserHash(request.storageUserId), prefix: PREFIX, ordinal: 0 });
  await storage.putObject(sidecarKey, Buffer.from(JSON.stringify({ ordinal: 0, status: 'completed' })));
  await storage.deleteObject(original.planObjectKey);
  await expect(resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: PREFIX })).rejects.toMatchObject({ code: 'PLAN_CACHE_MISSING' });
  await storage.deleteObject(playbackOutlineKey(original.planObjectKey));
  await expect(resolveAndPersistTtsPlaybackPlan({ request: { ...request, settingsHash: 'different-voice' }, storage, s3Prefix: PREFIX })).rejects.toMatchObject({ code: 'PLAN_CACHE_MISSING' });
});

test.each(['hash', 'another-voice'])('empty sidecar directory after cache clear is not cached narration (%s)', async (settingsHash) => {
  const storage = memoryS3();
  await storage.putParsedPdf(DOCUMENT_ID, null, layout('A sentence.'), {
    operationId: 'first-parse', expected: null, signal: AbortSignal.timeout(1_000),
  });
  const original = await resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: PREFIX });
  const sidecarKey = ttsPlaybackSegmentSidecarArtifactKey({ ...request, settingsHash, storageUserHash: storageUserHash(request.storageUserId), prefix: PREFIX, ordinal: 0 });
  await storage.putObject(sidecarKey.slice(0, -'0.json'.length), Buffer.alloc(0));
  await storage.deleteObject(original.planObjectKey);
  await storage.deleteObject(playbackOutlineKey(original.planObjectKey));
  await expect(resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: PREFIX })).resolves.toMatchObject({ plannedSegments: original.plannedSegments });
});

test('an existing empty plan stays authoritative', async () => {
  const storage = memoryS3();
  await storage.putParsedPdf(DOCUMENT_ID, null, layout(''), {
    operationId: 'first-parse', expected: null, signal: AbortSignal.timeout(1_000),
  });
  const empty = await resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: PREFIX });
  expect(empty.plannedSegments).toEqual([]);
  const sidecarKey = ttsPlaybackSegmentSidecarArtifactKey({ ...request, storageUserHash: storageUserHash(request.storageUserId), prefix: PREFIX, ordinal: 0 });
  await storage.putObject(sidecarKey, Buffer.from('{}'));
  await expect(resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: PREFIX })).resolves.toMatchObject({ plannedSegments: [] });
});

test('a plan for a named layout is never built from a different layout', async () => {
  const storage = memoryS3();
  await storage.putParsedPdf(DOCUMENT_ID, null, layout('Old layout text.'), {
    operationId: 'first-parse', expected: null, signal: AbortSignal.timeout(1_000),
  });
  const revision = await storage.getParsedPdfRevision(DOCUMENT_ID, null, AbortSignal.timeout(1_000));
  await storage.putParsedPdf(DOCUMENT_ID, null, layout('New layout text.'), {
    operationId: 'reparse', expected: revision, signal: AbortSignal.timeout(1_000),
  });
  const namingFirstLayout = {
    ...request,
    planning: { documentSource: { ...request.planning.documentSource, layoutRevision: null } },
  };
  await expect(resolveAndPersistTtsPlaybackPlan({ request: namingFirstLayout, storage, s3Prefix: PREFIX }))
    .rejects.toThrow('layout changed');
  expect(await storage.objectExists(ttsPlaybackPlanArtifactKey({
    ...request, planSignature: computePlaybackPlanSignature(request, null), prefix: PREFIX,
  }))).toBe(false);
});

test('a reparse that lands while a plan is derived moves the plan to the new layout identity', async () => {
  const storage = memoryS3();
  await storage.putParsedPdf(DOCUMENT_ID, null, layout('Old layout text.'), {
    operationId: 'first-parse', expected: null, signal: AbortSignal.timeout(1_000),
  });
  const readObject = storage.readObject.bind(storage);
  let reparsed = false;
  storage.readObject = async (key, signal) => {
    const body = await readObject(key, signal);
    if (!reparsed && key.includes('parsed')) {
      reparsed = true;
      const revision = await storage.getParsedPdfRevision(DOCUMENT_ID, null, AbortSignal.timeout(1_000));
      await storage.putParsedPdf(DOCUMENT_ID, null, layout('New layout text.'), {
        operationId: 'reparse', expected: revision, signal: AbortSignal.timeout(1_000),
      });
    }
    return body;
  };
  const plan = await resolveAndPersistTtsPlaybackPlan({ request, storage, s3Prefix: PREFIX });
  expect(reparsed).toBe(true);
  expect(plan.plannedSegments.map((segment) => segment.text)).toEqual(['New layout text.']);
  // Nothing was stored under the first layout's plan identity.
  expect(await storage.objectExists(ttsPlaybackPlanArtifactKey({
    ...request, planSignature: computePlaybackPlanSignature(request, null), prefix: PREFIX,
  }))).toBe(false);
});

test('a held plan from an earlier layout is not rebuilt from the reparsed layout', async () => {
  const storage = memoryS3();
  await storage.putParsedPdf(DOCUMENT_ID, null, layout('Old layout text.'), {
    operationId: 'first-parse', expected: null, signal: AbortSignal.timeout(1_000),
  });
  const heldKey = ttsPlaybackPlanArtifactKey({
    ...request, planSignature: computePlaybackPlanSignature(request, null), prefix: PREFIX,
  });
  const revision = await storage.getParsedPdfRevision(DOCUMENT_ID, null, AbortSignal.timeout(1_000));
  await storage.putParsedPdf(DOCUMENT_ID, null, layout('New layout text.'), {
    operationId: 'reparse', expected: revision, signal: AbortSignal.timeout(1_000),
  });
  await expect(resolveAndPersistTtsPlaybackPlan({
    request: { ...request, planObjectKey: heldKey }, storage, s3Prefix: PREFIX,
  })).rejects.toThrow('earlier PDF layout');
  expect(await storage.objectExists(heldKey)).toBe(false);

  // A held plan for the current layout is rebuilt as before.
  const currentKey = ttsPlaybackPlanArtifactKey({
    ...request, planSignature: computePlaybackPlanSignature(request, 'reparse'), prefix: PREFIX,
  });
  const rebuilt = await resolveAndPersistTtsPlaybackPlan({
    request: { ...request, planObjectKey: currentKey }, storage, s3Prefix: PREFIX,
  });
  expect(rebuilt.plannedSegments.map((segment) => segment.text)).toEqual(['New layout text.']);
});

test('a session prepare refuses a held plan from another layout before any session exists', () => {
  const keyFor = (revision: string | null) => ttsPlaybackPlanArtifactKey({
    ...request, planSignature: computePlaybackPlanSignature(request, revision), prefix: PREFIX,
  });
  const naming = (planObjectKey: string, layoutRevision: string | null | undefined) => ({
    ...request,
    planObjectKey,
    planning: { documentSource: { ...request.planning.documentSource, layoutRevision } },
  });
  expect(() => assertHeldPlanMatchesLayout(naming(keyFor(null), 'reparse'), PREFIX)).toThrow(PlanLayoutChangedError);
  expect(() => assertHeldPlanMatchesLayout(naming(keyFor('reparse'), 'reparse'), PREFIX)).not.toThrow();
  expect(() => assertHeldPlanMatchesLayout(naming(keyFor(null), null), PREFIX)).not.toThrow();
  // Without a named revision only the plan job, which reads the stored one, can tell.
  expect(() => assertHeldPlanMatchesLayout(naming(keyFor(null), undefined), PREFIX)).not.toThrow();
  try {
    assertHeldPlanMatchesLayout(naming(keyFor(null), 'reparse'), PREFIX);
  } catch (error) {
    expect(error).toMatchObject({ code: 'PLAN_LAYOUT_CHANGED', retryable: false });
  }
});
