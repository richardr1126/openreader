import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { expect, test } from 'vitest';
import { createArtifactStorage } from '../../src/infrastructure/storage';
import {
  assertHeldPlanMatchesLayout,
  computePlaybackPlanSignature,
  PlanLayoutChangedError,
  readParsedPdfLayoutRevision,
  resolveAndPersistTtsPlaybackPlan,
} from '../../src/jobs/playback/plan';
import { ttsPlaybackPlanArtifactKey } from '../../src/storage/artifact-addressing';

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
