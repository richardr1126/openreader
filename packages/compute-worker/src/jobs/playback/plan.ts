import { normalizeLanguageTag } from '@openreader/tts/language';
import { mergeOmittedRanges, normalizeSpeechText, type OmittedRange } from '@openreader/tts/speech-text';
import { normalizeVoiceCustomization } from '@openreader/tts/voice-customization';
import { buildHtmlSourceUnits, mdToPlainText, parseHtmlBlocks } from '@openreader/tts/html-blocks';
import { markdownRubyOmittedRanges } from '@openreader/tts/ruby-markdown';
import { buildPdfPageSourceUnits } from '@openreader/tts/pdf-sources';
import {
  buildSegmentKeyPrefix,
  normalizeSourceText,
  planCanonicalTtsSegments,
  type CanonicalTtsSourceUnit,
} from '@openreader/tts/segment-plan';
import { buildTtsPlaybackSettingsHash, computeSegmentationSignature } from '@openreader/tts/segments';
import { isTtsProviderType } from '@openreader/tts/provider-catalog';
import { isTtsStandaloneAudioFormat, type TTSSegmentSettings } from '@openreader/tts/types';
import { extractEpubSpine } from '../../inference/epub/spine-text';
import { extractPdfOutlineFromBytes } from '../../inference/pdf/outline';
import { playbackOutlineKey, type OutlineEntry } from '@openreader/tts/chapters';
import { readPlaybackOutline } from './outline';
import type { ParsedPdfDocument } from '../../operations/contracts';
import type { JobAttempt } from '../../operations/types';
import { prepareArtifactWrite, publishOrAdoptArtifact } from '../../storage/artifact-write';
import {
  documentSourceKey,
  parsedPdfArtifactKey,
  ttsPlaybackPlanArtifactKey,
} from '../../storage/artifact-addressing';
import { isNotFound, PARSED_PDF_NARRATION_REVISION_METADATA, type ArtifactStorage } from '../../infrastructure/storage';
import { storageUserHash } from '../../storage/prefix-cleanup';
import { inspectVariantSettings } from '../../storage/cached-variants';
import type { TtsPlaybackPlanCapableRequest } from './schemas';

export type TtsPlaybackSegmentInput = {
  ordinal: number;
  segmentKey?: string | null;
  text: string;
  rubyOmittedRanges?: OmittedRange[];
  locator: unknown;
};

export function parseTtsSettings(value: unknown): TTSSegmentSettings {
  let raw = value;
  if (typeof raw === 'string') raw = JSON.parse(raw);
  if (!raw || typeof raw !== 'object') {
    throw new Error('TTS playback settingsJson must be an object');
  }
  const rec = raw as Record<string, unknown>;
  const ttsModel = typeof rec.ttsModel === 'string'
    ? rec.ttsModel
    : typeof rec.model === 'string'
      ? rec.model
      : null;
  const nativeSpeed = rec.nativeSpeed ?? rec.speed;
  const ttsInstructions = typeof rec.ttsInstructions === 'string'
    ? rec.ttsInstructions
    : typeof rec.instructions === 'string'
      ? rec.instructions
      : '';
  if (typeof rec.providerRef !== 'string') throw new Error('TTS playback settings missing providerRef');
  if (!isTtsProviderType(rec.providerType)) throw new Error('TTS playback settings missing providerType');
  if (typeof ttsModel !== 'string') throw new Error('TTS playback settings missing ttsModel');
  if (typeof rec.voice !== 'string') throw new Error('TTS playback settings missing voice');
  if (!Number.isFinite(Number(nativeSpeed))) throw new Error('TTS playback settings missing nativeSpeed');
  return {
    providerRef: rec.providerRef,
    providerType: rec.providerType,
    ttsModel,
    voice: rec.voice,
    nativeSpeed: Number(nativeSpeed),
    ...(isTtsStandaloneAudioFormat(rec.audioStorageFormat) ? { audioStorageFormat: rec.audioStorageFormat } : {}),
    ttsInstructions,
    ...(typeof rec.ttsModelOptions === 'string' ? { ttsModelOptions: rec.ttsModelOptions } : {}),
    language: typeof rec.language === 'string' ? normalizeLanguageTag(rec.language) : 'en',
    ...(rec.speechText ? { speechText: normalizeSpeechText(rec.speechText) } : {}),
    ...(rec.voiceCustomization ? { voiceCustomization: normalizeVoiceCustomization(rec.voiceCustomization) } : {}),
  };
}

export async function resolvePlaybackSourceUnits(
  request: TtsPlaybackPlanCapableRequest,
  storage: Pick<ArtifactStorage, 'readObject'>,
  s3Prefix: string,
  onOutline?: (outline: OutlineEntry[]) => void,
): Promise<CanonicalTtsSourceUnit[]> {
  const documentSource = request.planning.documentSource;
  if (!documentSource) return [];
  if (request.readerType === 'pdf') {
    return derivePdfSourceUnits(request, documentSource, storage, s3Prefix, onOutline);
  }
  if (request.readerType === 'epub') {
    return deriveEpubSourceUnits(request, documentSource, storage, s3Prefix, onOutline);
  }
  return deriveHtmlSourceUnits(request, documentSource, storage, s3Prefix, onOutline);
}

async function deriveHtmlSourceUnits(
  request: TtsPlaybackPlanCapableRequest,
  documentSource: NonNullable<TtsPlaybackPlanCapableRequest['planning']['documentSource']>,
  storage: Pick<ArtifactStorage, 'readObject'>,
  s3Prefix: string,
  onOutline?: (outline: OutlineEntry[]) => void,
): Promise<CanonicalTtsSourceUnit[]> {
  const sourceKey = documentSourceKey({
    documentId: request.documentId,
    namespace: documentSource.namespace,
    prefix: s3Prefix,
  });
  const bytes = await storage.readObject(sourceKey);
  const source = Buffer.from(bytes).toString('utf8');
  const blocks = parseHtmlBlocks(source, Boolean(documentSource.isPlainText));
  onOutline?.(blocks.filter(block => block.kind === 'heading').map(block => ({
    title: block.plainText, depth: (block.headingLevel ?? 1) - 1,
    target: { readerType: 'html', location: block.anchorId },
  })));
  const units = buildHtmlSourceUnits(blocks);
  if (documentSource.isPlainText) return units;
  const rangesByKey = new Map(blocks.filter(block => block.kind !== 'code').map(block => [
    block.anchorId, markdownRubyOmittedRanges(block.raw, block.plainText, raw => mdToPlainText(raw, block.kind)),
  ]));
  return units.map(unit => {
    const rubyOmittedRanges = rangesByKey.get(unit.sourceKey);
    return rubyOmittedRanges?.length ? { ...unit, rubyOmittedRanges } : unit;
  });
}

async function deriveEpubSourceUnits(
  request: TtsPlaybackPlanCapableRequest,
  documentSource: NonNullable<TtsPlaybackPlanCapableRequest['planning']['documentSource']>,
  storage: Pick<ArtifactStorage, 'readObject'>,
  s3Prefix: string,
  onOutline?: (outline: OutlineEntry[]) => void,
): Promise<CanonicalTtsSourceUnit[]> {
  const sourceKey = documentSourceKey({
    documentId: request.documentId,
    namespace: documentSource.namespace,
    prefix: s3Prefix,
  });
  const { items: spine, outline } = await extractEpubSpine(await storage.readObject(sourceKey));
  onOutline?.(outline);
  if (spine.length === 0) return [];

  const units: CanonicalTtsSourceUnit[] = [];
  for (const item of spine) {
    const chapterText = normalizeSourceText(item.text);
    let searchFrom = 0;
    for (let blockIdx = 0; blockIdx < item.blocks.length; blockIdx += 1) {
      const block = item.blocks[blockIdx];
      const normalized = normalizeSourceText(block);
      if (!normalized) continue;
      const found = chapterText.indexOf(normalized, searchFrom);
      const chapterOffset = found >= 0 ? found : searchFrom;
      const rubyOmittedRanges = item.blockRubyRanges?.[blockIdx];
      units.push({
        sourceKey: `spine:${item.index}:${item.href}#${chapterOffset}`,
        text: block,
        ...(Array.isArray(rubyOmittedRanges) && rubyOmittedRanges.length ? { rubyOmittedRanges } : {}),
        locator: {
          readerType: 'epub',
          spineHref: item.href,
          spineIndex: item.index,
          charOffset: chapterOffset,
        } as CanonicalTtsSourceUnit['locator'],
      });
      searchFrom = Math.min(chapterText.length, chapterOffset + normalized.length);
    }
  }
  return units;
}

async function derivePdfSourceUnits(
  request: TtsPlaybackPlanCapableRequest,
  documentSource: NonNullable<TtsPlaybackPlanCapableRequest['planning']['documentSource']>,
  storage: Pick<ArtifactStorage, 'readObject'>,
  s3Prefix: string,
  onOutline?: (outline: OutlineEntry[]) => void,
): Promise<CanonicalTtsSourceUnit[]> {
  const artifactKey = parsedPdfArtifactKey({
    documentId: request.documentId,
    namespace: documentSource.namespace,
    parserVersion: documentSource.parserVersion,
    prefix: s3Prefix,
  });
  const raw = await storage.readObject(artifactKey);
  const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as ParsedPdfDocument;
  if (onOutline) {
    const outline = parsed.outline ?? await extractPdfOutlineFromBytes(await storage.readObject(documentSourceKey({
      documentId: request.documentId, namespace: documentSource.namespace, prefix: s3Prefix,
    })));
    onOutline(outline);
  }
  const pages = [...(parsed.pages ?? [])].sort((a, b) => a.pageNumber - b.pageNumber);
  const units: CanonicalTtsSourceUnit[] = [];
  for (const page of pages) {
    units.push(...buildPdfPageSourceUnits(page, page.pageNumber, documentSource.skipBlockKinds ?? []));
  }
  return units;
}

function perSegmentLocator(
  ownerLocator: CanonicalTtsSourceUnit['locator'],
  offset: number,
): unknown {
  if (ownerLocator && ownerLocator.readerType === 'epub') {
    const base = Math.max(0, Math.floor(ownerLocator.charOffset ?? 0));
    return { ...ownerLocator, charOffset: base + Math.max(0, Math.floor(offset)) };
  }
  return ownerLocator;
}

export function planTtsPlaybackSegments(
  request: TtsPlaybackPlanCapableRequest,
  sourceUnits: CanonicalTtsSourceUnit[],
): TtsPlaybackSegmentInput[] {
  if (sourceUnits.length === 0) return [];
  const plan = planCanonicalTtsSegments(sourceUnits, {
    readerType: request.readerType,
    maxBlockLength: request.planning.maxBlockLength,
    keyPrefix: buildSegmentKeyPrefix(request.documentId, request.readerType),
    enforceSourceBoundaries: Boolean(request.planning.enforceSourceBoundaries),
    language: request.planning.language || parseTtsSettings(request.settingsJson).language,
  });
  return plan.segments.map((segment, index) => ({
    ordinal: index,
    segmentKey: segment.key,
    text: segment.text,
    ...(Array.isArray(segment.rubyOmittedRanges) && segment.rubyOmittedRanges.length
      ? { rubyOmittedRanges: segment.rubyOmittedRanges }
      : {}),
    locator: perSegmentLocator(segment.ownerLocator, segment.startAnchor.offset),
  }));
}

export function resolvePlaybackStartOrdinal(
  segments: TtsPlaybackSegmentInput[],
  request: TtsPlaybackPlanCapableRequest,
): number {
  if (segments.length === 0) return 0;
  if (request.planning.selectedOrdinal === undefined) {
    throw new Error('TTS playback start requires a worker-plan ordinal');
  }
  const selectedOrdinal = Math.max(0, Math.floor(request.planning.selectedOrdinal));
  const match = segments.find((segment) => segment.ordinal === selectedOrdinal);
  if (!match) {
    throw new Error(`TTS playback start ordinal ${selectedOrdinal} is not present in the canonical plan`);
  }
  return match.ordinal;
}

/**
 * The revision of a PDF layout, or null for one written before every parse
 * recorded its own. Each parse writes a new revision, so it names one body.
 */
export async function readParsedPdfLayoutRevision(
  storage: Pick<ArtifactStorage, 'headObject'>,
  input: { documentId: string; namespace: string | null; parserVersion?: string },
  s3Prefix: string,
): Promise<string | null> {
  if (!storage.headObject) return null;
  const head = await storage.headObject(parsedPdfArtifactKey({ ...input, prefix: s3Prefix }));
  return head?.metadata[PARSED_PDF_NARRATION_REVISION_METADATA] || null;
}

async function readPlaybackPlanLayoutRevision(
  request: Pick<TtsPlaybackPlanCapableRequest, 'documentId' | 'readerType' | 'planning'>,
  storage: Pick<ArtifactStorage, 'headObject'>,
  s3Prefix: string,
): Promise<string | null> {
  const documentSource = request.planning.documentSource;
  if (request.readerType !== 'pdf' || !documentSource) return null;
  return readParsedPdfLayoutRevision(storage, {
    documentId: request.documentId,
    namespace: documentSource.namespace,
    parserVersion: documentSource.parserVersion,
  }, s3Prefix);
}

/**
 * The layout revision a request's plan belongs to. The app names it, because
 * its audio settings hash is built from the same revision, so a plan and the
 * audio recorded against its ordinals always come from one layout. A request
 * without one (an app deployed before the worker) reads the current layout.
 */
export async function resolvePlaybackPlanLayoutRevision(
  request: Pick<TtsPlaybackPlanCapableRequest, 'documentId' | 'readerType' | 'planning'>,
  storage: Pick<ArtifactStorage, 'headObject'>,
  s3Prefix: string,
): Promise<string | null> {
  const named = request.planning.documentSource?.layoutRevision;
  return named !== undefined ? named : readPlaybackPlanLayoutRevision(request, storage, s3Prefix);
}

export function computePlaybackPlanSignature(
  request: TtsPlaybackPlanCapableRequest,
  layoutRevision: string | null,
): string {
  const documentSource = request.planning.documentSource;
  return computeSegmentationSignature({
    maxBlockLength: request.planning.maxBlockLength ?? null,
    language: request.planning.language ?? parseTtsSettings(request.settingsJson).language ?? null,
    enforceSourceBoundaries: Boolean(request.planning.enforceSourceBoundaries),
    skipBlockKinds: documentSource?.skipBlockKinds ?? [],
    isPlainText: Boolean(documentSource?.isPlainText),
    // Plans contain user-scoped document text and settings metadata. Include
    // the storage owner in their stable identity so identical content owned by
    // different users cannot reuse an operation or artifact across scopes.
    // A layout revision joins only when present, so a never-reparsed PDF keeps
    // its existing plan identity.
    namespace: JSON.stringify([
      documentSource?.namespace ?? null,
      request.storageUserId,
      ...(layoutRevision ? [layoutRevision] : []),
    ]),
  });
}

async function persistTtsPlaybackPlan(input: {
  write: (body: Buffer, contentType: string) => Promise<void>;
  planObjectKey: string;
  request: TtsPlaybackPlanCapableRequest;
  segments: TtsPlaybackSegmentInput[];
}): Promise<string> {
  const artifact = {
    schemaVersion: 1 as const,
    sessionId: input.request.sessionId,
    storageUserId: input.request.storageUserId,
    documentId: input.request.documentId,
    documentVersion: input.request.documentVersion,
    readerType: input.request.readerType,
    settingsHash: input.request.settingsHash,
    settingsJson: input.request.settingsJson,
    segments: input.segments.map((segment) => ({
      ordinal: segment.ordinal,
      segmentKey: segment.segmentKey ?? null,
      text: segment.text,
      locator: segment.locator,
      ...(Array.isArray(segment.rubyOmittedRanges) && segment.rubyOmittedRanges.length
        ? { rubyOmittedRanges: segment.rubyOmittedRanges }
        : {}),
    })),
  };
  await input.write(Buffer.from(JSON.stringify(artifact)), 'application/json');
  return input.planObjectKey;
}

export async function readPersistedTtsPlaybackPlanSegments(
  storage: Pick<ArtifactStorage, 'readObject'>,
  planObjectKey: string,
  expectedScope?: { documentId: string; documentVersion: number; readerType: string },
): Promise<TtsPlaybackSegmentInput[] | null> {
  let bytes: ArrayBuffer;
  try {
    bytes = await storage.readObject(planObjectKey);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as {
    schemaVersion?: unknown;
    documentId?: unknown;
    documentVersion?: unknown;
    readerType?: unknown;
    segments?: Array<{
      ordinal?: unknown;
      segmentKey?: unknown;
      text?: unknown;
      rubyOmittedRanges?: unknown;
      locator?: unknown;
    }>;
  };
  if (parsed.schemaVersion !== 1) {
    throw new Error(`Unsupported TTS playback plan schema version: ${String(parsed.schemaVersion)}`);
  }
  if (expectedScope && (parsed.documentId !== expectedScope.documentId
    || parsed.documentVersion !== expectedScope.documentVersion || parsed.readerType !== expectedScope.readerType)) {
    throw new Error('TTS playback plan scope mismatch');
  }
  if (!Array.isArray(parsed.segments)) throw new Error('TTS playback plan artifact missing segments');
  return parsed.segments.map((row) => {
    const ordinal = Number(row.ordinal);
    const text = typeof row.text === 'string' ? row.text : '';
    if (!Number.isFinite(ordinal) || !text) {
      throw new Error('TTS playback plan segment requires ordinal and text');
    }
    const rawRanges = row.rubyOmittedRanges;
    if (rawRanges !== undefined && (!Array.isArray(rawRanges) || rawRanges.some(range =>
      !Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger)
      || range[0] < 0 || range[0] >= range[1] || range[1] > text.length))) {
      throw new Error('TTS playback plan has invalid ruby omission ranges');
    }
    const rubyOmittedRanges = mergeOmittedRanges(rawRanges as OmittedRange[] | undefined, undefined, text.length);
    return {
      ordinal: Math.max(0, Math.floor(ordinal)),
      segmentKey: typeof row.segmentKey === 'string' ? row.segmentKey : null,
      text,
      ...(rubyOmittedRanges.length ? { rubyOmittedRanges } : {}),
      locator: row.locator ?? null,
    };
  });
}

const MAX_LAYOUT_REVISION_ATTEMPTS = 3;

/** A tab still holds a plan from before a PDF layout redo. It must re-plan. */
export class PlanLayoutChangedError extends Error {
  readonly code = 'PLAN_LAYOUT_CHANGED';
  readonly retryable = false;

  constructor() {
    super('This reading plan belongs to an earlier PDF layout. Reload the document.');
    this.name = 'PlanLayoutChangedError';
  }
}

export class PlanCacheMissingError extends Error {
  readonly code = 'PLAN_CACHE_MISSING';
  readonly retryable = false;

  constructor() {
    super('The reading plan is missing while cached narration still exists. Clear the document cache in Storage to rebuild it safely.');
    this.name = 'PlanCacheMissingError';
  }
}

/** A plan is voice-independent; its active settings hash is not. Match each
 * stored variant against the same segmentation inputs before concluding that
 * a plan has been lost. An outline alone can survive an interrupted first write. */
async function hasCachedNarrationForMissingPlan(
  request: TtsPlaybackPlanCapableRequest,
  storage: ArtifactStorage,
  s3Prefix: string,
  layoutRevision: string | null,
): Promise<boolean> {
  const sidecarRoot = `${s3Prefix}/tts_playback_segments_v1/users/${storageUserHash(request.storageUserId)}/docs/${request.documentId}/${Math.max(0, Math.floor(request.documentVersion))}/`;
  const variants = await storage.listChildPrefixes(sidecarRoot);
  if (variants.length === 0) return false;
  const segmentation = {
    maxBlockLength: request.planning.maxBlockLength ?? null,
    language: request.planning.language ?? parseTtsSettings(request.settingsJson).language ?? null,
    enforceSourceBoundaries: Boolean(request.planning.enforceSourceBoundaries),
    skipBlockKinds: request.planning.documentSource?.skipBlockKinds ?? [],
    isPlainText: Boolean(request.planning.documentSource?.isPlainText),
    namespace: null,
  };
  for (const hash of variants) {
    const { hasSidecars, settingsJson: rawSettings } = await inspectVariantSettings(storage, `${sidecarRoot}${hash}/segments/`, true);
    if (!hasSidecars) continue;
    if (hash === request.settingsHash) return true;
    // A legacy or unreadable variant cannot prove its ordinal cache is
    // unrelated, even if both the plan and its outline have disappeared.
    if (rawSettings === null) return true;
    try {
      const settings = parseTtsSettings(rawSettings);
      if (buildTtsPlaybackSettingsHash(settings, segmentation, layoutRevision) === hash) return true;
    } catch { return true; }
  }
  return false;
}

function playbackPlanObjectKeyFor(request: TtsPlaybackPlanCapableRequest, revision: string | null, s3Prefix: string) {
  const planSignature = computePlaybackPlanSignature(request, revision);
  return {
    planSignature,
    planObjectKey: ttsPlaybackPlanArtifactKey({
      documentId: request.documentId,
      documentVersion: request.documentVersion,
      readerType: request.readerType,
      planSignature,
      prefix: s3Prefix,
    }),
  };
}

/**
 * Audio is recorded per ordinal under the request's settings hash, which names
 * one layout. A held plan from another layout would pair that audio with other
 * text, so it is refused rather than played or rebuilt. Without a named
 * revision the check waits for the plan job, which reads the stored one.
 */
export function assertHeldPlanMatchesLayout(request: TtsPlaybackPlanCapableRequest, s3Prefix: string): void {
  const revision = request.planning.documentSource?.layoutRevision;
  if (!request.planObjectKey || revision === undefined) return;
  if (playbackPlanObjectKeyFor(request, revision, s3Prefix).planObjectKey !== request.planObjectKey) {
    throw new PlanLayoutChangedError();
  }
}

export async function resolveAndPersistTtsPlaybackPlan(input: {
  request: TtsPlaybackPlanCapableRequest;
  storage: ArtifactStorage;
  s3Prefix: string;
  requireStartOrdinal?: boolean;
  attempt?: JobAttempt;
}): Promise<{
  planObjectKey: string;
  planSignature: string;
  plannedSegments: TtsPlaybackSegmentInput[];
  startOrdinal: number;
}> {
  const heldPlanObjectKey = input.request.planObjectKey;
  const namedRevision = input.request.planning.documentSource?.layoutRevision;
  const readLayoutRevision = () => readPlaybackPlanLayoutRevision(input.request, input.storage, input.s3Prefix);
  for (let tries = 1; ; tries += 1) {
    const revision = namedRevision !== undefined ? namedRevision : await readLayoutRevision();
    const { planSignature, planObjectKey } = playbackPlanObjectKeyFor(input.request, revision, input.s3Prefix);
    if (heldPlanObjectKey && heldPlanObjectKey !== planObjectKey) throw new PlanLayoutChangedError();
    const write = await prepareArtifactWrite(input.storage, planObjectKey, input.attempt);
    let plannedSegments = await readPersistedTtsPlaybackPlanSegments(input.storage, planObjectKey);
    let outline = await readPlaybackOutline(input.storage, planObjectKey);
    if (plannedSegments === null) {
      // Plan keys are deliberately stable across segmenter changes. If an
      // immutable plan is lost while its ordinal-addressed audio survives,
      // rebuilding under that key could serve the wrong passage.
      if (await hasCachedNarrationForMissingPlan(input.request, input.storage, input.s3Prefix, revision)) {
        // A concurrent planner may have published the plan and begun synthesis
        // since our first read. Adopt that plan instead of rejecting it.
        plannedSegments = await readPersistedTtsPlaybackPlanSegments(input.storage, planObjectKey);
        if (plannedSegments === null) throw new PlanCacheMissingError();
      }
    }
    const persistOutline = async () => {
      const outlineWrite = await prepareArtifactWrite(input.storage, playbackOutlineKey(planObjectKey), input.attempt);
      await publishOrAdoptArtifact(
        () => outlineWrite(Buffer.from(JSON.stringify({ schemaVersion: 1, storageUserId: input.request.storageUserId, outline: outline ?? [] })), 'application/json'),
        () => readPlaybackOutline(input.storage, planObjectKey),
        input.attempt,
      );
    };
    if (plannedSegments !== null && outline === null) {
      const source = input.request.planning.documentSource;
      if (input.request.readerType === 'pdf' && source) {
        // Even a held plan from an older layout gets titles from the original
        // PDF, without consulting or re-deriving the current layout's text.
        outline = await extractPdfOutlineFromBytes(await input.storage.readObject(documentSourceKey({
          documentId: input.request.documentId, namespace: source.namespace, prefix: input.s3Prefix,
        })));
      } else {
        await resolvePlaybackSourceUnits(input.request, input.storage, input.s3Prefix, value => { outline = value; });
      }
      await persistOutline();
    }
    if (plannedSegments === null) {
      const units = await resolvePlaybackSourceUnits(input.request, input.storage, input.s3Prefix, value => { outline = value; });
      // A reparse can replace the layout between naming its revision and
      // reading its body. Each reparse has its own revision, so an unchanged
      // revision proves the body belongs to the plan identity computed from it.
      if (await readLayoutRevision() !== revision) {
        if (namedRevision === undefined && tries < MAX_LAYOUT_REVISION_ATTEMPTS) continue;
        throw new Error('The PDF layout changed while its reading plan was being prepared. Reload the document.');
      }
      await persistOutline();
      // Existing plans and cached audio keep every original key and ordinal.
      if (plannedSegments === null) {
        const computed = planTtsPlaybackSegments(input.request, units);
        const winner = await publishOrAdoptArtifact(
          () => persistTtsPlaybackPlan({ write, planObjectKey, request: input.request, segments: computed }),
          () => readPersistedTtsPlaybackPlanSegments(input.storage, planObjectKey, input.request),
          input.attempt,
        );
        plannedSegments = winner ?? computed;
      }
    }
    return {
      planObjectKey,
      planSignature,
      plannedSegments,
      startOrdinal: input.requireStartOrdinal
        ? resolvePlaybackStartOrdinal(plannedSegments, input.request)
        : 0,
    };
  }
}
