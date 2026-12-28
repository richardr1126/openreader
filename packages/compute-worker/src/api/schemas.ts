import { z } from 'zod';
import { isTtsProviderType, type TtsProviderType } from '@openreader/tts/provider-catalog';
import { TTS_SPEECH_MAX_TEXT_CHARS, TTS_VOICE_PREVIEW_MAX_TEXT_CHARS } from '../jobs/playback/voice-preview';

const bboxSchema = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const parsedPdfBlockKindSchema = z.enum([
  'abstract', 'algorithm', 'aside_text', 'chart', 'content', 'formula',
  'doc_title', 'figure_title', 'footer', 'footnote', 'formula_number',
  'header', 'image', 'number', 'paragraph_title', 'reference',
  'reference_content', 'seal', 'table', 'text', 'vision_footnote',
]);
const documentIdSchema = z.string().trim().regex(/^[a-f0-9]{64}$/i);
const namespaceSchema = z.string().trim().regex(/^[a-zA-Z0-9._-]{1,128}$/).nullable();

export const parsedPdfPageSchema = z.object({
  pageNumber: z.number(),
  width: z.number(),
  height: z.number(),
  blocks: z.array(z.object({
    id: z.string(),
    kind: parsedPdfBlockKindSchema,
    fragments: z.array(z.object({
      page: z.number(),
      bbox: bboxSchema,
      text: z.string(),
      readingOrder: z.number(),
      modelConfidence: z.number().optional(),
    })),
    text: z.string(),
    parentSectionId: z.string().optional(),
  })),
});

export const parsedPdfDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  documentId: z.string(),
  parserVersion: z.string(),
  parsedAt: z.number(),
  pages: z.array(parsedPdfPageSchema),
  outline: z.array(z.object({
    title: z.string(), depth: z.number(),
    target: z.object({ readerType: z.literal('pdf'), page: z.number() }),
  })).optional(),
});

export const ttsSentenceAlignmentSchema = z.object({
  sentence: z.string(),
  sentenceIndex: z.number(),
  words: z.array(z.object({
    text: z.string(),
    startSec: z.number(),
    endSec: z.number(),
    charStart: z.number(),
    charEnd: z.number(),
  })),
});

export const pdfOperationCreateSchema = z.object({
  documentId: documentIdSchema,
  namespace: namespaceSchema,
  documentObjectKey: z.string().trim().min(1).max(2048),
  replaceToken: z.string().trim().min(1).max(256).optional(),
});

export const documentPreviewOperationCreateSchema = z.object({
  documentId: documentIdSchema,
  namespace: namespaceSchema,
  documentType: z.enum(['pdf', 'epub', 'markdown', 'text']),
  sourceObjectKey: z.string().trim().min(1).max(2048),
  sourceLastModifiedMs: z.number().int().nonnegative(),
  previewKind: z.literal('card'),
  rendererVersion: z.string().trim().min(1).max(256).optional(),
  targetWidth: z.number().int().min(1).max(2048).optional(),
}).strict();

export const documentPreviewResolveSchema = documentPreviewOperationCreateSchema;

export const documentConversionOperationCreateSchema = z.object({
  conversionId: z.string().trim().regex(/^[a-f0-9]{8,128}$/i),
  namespace: namespaceSchema,
  sourceObjectKey: z.string().trim().min(1).max(2048),
  sourceLastModifiedMs: z.number().int().nonnegative(),
  sourceContentType: z.string().trim().min(1).max(256),
  sourceEtag: z.string().trim().min(1).max(256).nullable().optional(),
  converterVersion: z.string().trim().min(1).max(256).optional(),
}).strict();

export const documentConversionResolveSchema = documentConversionOperationCreateSchema;

export const accountExportOperationCreateSchema = z.object({
  artifactId: z.string().trim().regex(/^[a-f0-9]{8,128}$/i),
  userId: z.string().trim().min(1).max(256),
  storageUserId: z.string().trim().min(1).max(256),
  namespace: namespaceSchema,
  schemaVersion: z.number().int().positive(),
  manifestHash: z.string().trim().regex(/^[a-f0-9]{64}$/i),
  manifestObjectKey: z.string().trim().min(1).max(2048),
}).strict();

export const accountExportResolveSchema = accountExportOperationCreateSchema.pick({
  artifactId: true,
  storageUserId: true,
  namespace: true,
  schemaVersion: true,
  manifestHash: true,
});

export const emailDeliveryOperationCreateSchema = z.object({
  deliveryId: z.uuid(),
  purpose: z.enum(['email_verification', 'password_reset', 'admin_test']),
  envelopeCiphertext: z.string().min(24).max(32_768),
  envelopeIv: z.string().min(12).max(128),
  expiresAt: z.number().int().positive(),
}).strict();

export const modelParamsSchema = z.object({
  model: z.enum(['kokoro-82m']),
}).strict();

export const modelDownloadProgressSchema = z.object({
  downloadedBytes: z.number(),
  totalBytes: z.number(),
  components: z.array(z.object({
    name: z.string(),
    totalBytes: z.number(),
    downloadedBytes: z.number(),
    state: z.enum(['pending', 'downloading', 'verifying', 'ready', 'failed']),
  })).optional(),
});

export const ttsPlaybackPlanningSchema = z.object({
  selectedOrdinal: z.number().int().nonnegative().optional(),
  maxBlockLength: z.number().int().positive().max(20_000).optional(),
  enforceSourceBoundaries: z.boolean().optional(),
  language: z.string().trim().min(1).max(32).optional(),
  documentSource: z.object({
    namespace: z.string().trim().min(1).max(128).nullable(),
    skipBlockKinds: z.array(z.string().trim().min(1).max(64)).max(64).optional(),
    extent: z.enum(['section', 'document']),
    isPlainText: z.boolean().optional(),
    /** The PDF layout revision the caller's audio identity was built from. */
    layoutRevision: z.string().trim().min(1).max(256).nullable().optional(),
    parserVersion: z.string().trim().min(1).max(256).optional(),
  }).strict().optional(),
}).strict();

export const ttsPlaybackPlanOperationCreateSchema = z.object({
  userId: z.string().trim().min(1).max(256),
  storageUserId: z.string().trim().min(1).max(256),
  documentId: documentIdSchema,
  documentVersion: z.number().int().nonnegative(),
  readerType: z.enum(['pdf', 'epub', 'html']),
  settingsHash: z.string().trim().min(1).max(256),
  settingsJson: z.unknown(),
  planning: ttsPlaybackPlanningSchema,
}).strict();

/** A plan lookup. A held plan from another layout is refused, as a session would refuse it. */
export const ttsPlaybackPlanResolveSchema = ttsPlaybackPlanOperationCreateSchema.extend({
  planObjectKey: z.string().trim().min(1).max(2048).optional(),
}).strict();

export const ttsPlaybackOperationCreateSchema = ttsPlaybackPlanOperationCreateSchema.extend({
  sessionId: z.string().trim().min(1).max(128),
  planObjectKey: z.string().trim().min(1).max(2048),
  generationRunId: z.string().trim().min(1).max(128).optional(),
  expiresAt: z.number().int().positive().optional(),
  aheadWindow: z.number().int().positive().max(4096).optional(),
  backgroundExtent: z.enum(['section', 'document']).optional(),
  generationExtent: z.enum(['window', 'document']).optional(),
  retryErroredSegments: z.boolean().optional(),
}).strict();

export const ttsPlaybackSessionPrepareSchema = ttsPlaybackOperationCreateSchema.extend({
  generationRunId: z.string().trim().min(1).max(128),
}).strict();

/** One short in-memory voice sample; never part of a playback session. */
export const ttsVoicePreviewRequestSchema = z.object({
  userId: z.string().trim().min(1).max(256).optional(),
  settings: z.object({
    providerRef: z.string().trim().min(1).max(256),
    providerType: z.string().refine((value): value is TtsProviderType => isTtsProviderType(value)),
    ttsModel: z.string().trim().min(1).max(256),
    voice: z.string().trim().min(1).max(512),
    nativeSpeed: z.number().min(0.5).max(3),
    ttsInstructions: z.string().max(4000).optional(),
    ttsModelOptions: z.string().max(16384).optional(),
    language: z.string().trim().min(1).max(64).optional(),
    voiceCustomization: z.object({
      pieceCharacterLimit: z.number().int().min(50).max(450).nullable(),
      piecePauseMilliseconds: z.number().int().min(0).max(2000).nullable(),
      blockPauseMilliseconds: z.number().int().min(0).max(2000).nullable(),
    }).strict().optional(),
  }).strict(),
  text: z.string().trim().min(1).max(TTS_VOICE_PREVIEW_MAX_TEXT_CHARS),
}).strict();

/** One in-memory clip of API speech: the preview's request with room for a paragraph or two. */
export const ttsSpeechRequestSchema = ttsVoicePreviewRequestSchema.extend({
  text: z.string().trim().min(1).max(TTS_SPEECH_MAX_TEXT_CHARS),
}).strict();

export const ttsPlaybackCursorUpdateSchema = z.object({
  sessionInstanceId: z.string().trim().min(1).max(256),
  ordinal: z.number().int().nonnegative(),
  playbackActive: z.boolean().optional(),
  expiresAt: z.number().int().positive().optional(),
});

export const ttsPlaybackCursorResponseSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  workerOpId: z.string().trim().min(1).nullable(),
  cursorOrdinal: z.number().int().nonnegative(),
  playbackActive: z.boolean(),
  expiresAt: z.number().int().positive(),
}).strict();

export const ttsPlaybackCacheClearSchema = z.object({
  storageUserId: z.string().trim().min(1).max(256),
  documentId: documentIdSchema,
  documentVersion: z.number().int().nonnegative().optional(),
  settingsHash: z.string().trim().min(1).max(256).optional(),
  namespace: z.string().trim().min(1).max(128).nullable(),
  readerType: z.enum(['pdf', 'epub', 'html']).optional(),
  repair: z.object({
    operationId: z.string().trim().min(1).max(128),
    updatedAt: z.number().int().nonnegative(),
  }).strict().optional(),
}).strict();

export const ttsPlaybackSessionResolveSchema = z.object({
  storageUserId: z.string().trim().min(1).max(256),
  documentId: documentIdSchema,
  documentVersion: z.number().int().nonnegative(),
  readerType: z.enum(['pdf', 'epub', 'html']),
  settingsHash: z.string().trim().min(1).max(256),
  planObjectKey: z.string().trim().min(1).max(2048),
  purpose: z.enum(['live', 'export-document']),
}).strict();

export const ttsPlaybackCacheReclaimSchema = z.object({
  storageUserId: z.string().trim().min(1).max(256),
  documentId: documentIdSchema,
  /**
   * The cache variant to keep. Omit `settingsHash` to keep every variant of
   * that version; pass null to reclaim every variant of the document.
   */
  keep: z.object({
    documentVersion: z.number().int().nonnegative(),
    settingsHash: z.string().trim().min(1).max(256).optional(),
  }).strict().nullable(),
}).strict();

export const ttsPlaybackCacheReclaimResponseSchema = z.object({
  reclaimedVariants: z.number(),
  deletedAudioObjects: z.number(),
  deletedSidecarObjects: z.number(),
  deletedExportObjects: z.number(),
  invalidatedPlaybackSessions: z.number(),
  invalidatedJobOperations: z.number(),
});

export const userStorageUsageSchema = z.object({
  storageUserId: z.string().trim().min(1).max(256),
  /** Scan the user's playback audio, sidecars, and exports. */
  includePlayback: z.boolean(),
  documentId: documentIdSchema.optional(),
  derivedDocumentIds: z.array(documentIdSchema).max(100),
  namespace: namespaceSchema,
}).strict();

export const userStorageUsageResponseSchema = z.object({
  documents: z.array(z.object({
    documentId: z.string(),
    variants: z.array(z.object({
      documentVersion: z.number(),
      settingsHash: z.string(),
      bytes: z.number(),
      objects: z.number(),
    })),
    exports: z.array(z.object({
      documentVersion: z.number().nullable(),
      settingsHash: z.string().nullable(),
      bytes: z.number(),
      objects: z.number(),
    })),
    derivedBytes: z.number(),
    derivedObjects: z.number(),
  })),
  scannedObjects: z.number(),
  truncated: z.boolean(),
});

export const maintenanceOperationCreateSchema = z.object({
  runId: z.string().uuid(),
  task: z.enum(['delete-users', 'expire-anonymous-users', 'reap-orphaned-blobs', 'cleanup-temp-uploads', 'retry-storage-cleanups', 'repair-storage-usage']),
  userIds: z.array(z.string().min(1).max(256)).max(100).optional(),
  idleBefore: z.number().int().positive().optional(),
  activeSince: z.number().int().nonnegative().optional(),
}).strict().refine((body) => body.task !== 'expire-anonymous-users' || body.idleBefore !== undefined, {
  // Without a cutoff the claim only finds already-marked accounts.
  message: 'idleBefore is required for expire-anonymous-users',
  path: ['idleBefore'],
});

export const maintenanceProgressSchema = z.object({
  phase: z.string(),
  completed: z.number(),
  failed: z.number(),
});

export const userStorageCleanupSchema = z.object({
  storageUserId: z.string().trim().min(1).max(256),
  namespace: z.string().trim().min(1).max(128).nullable(),
  documentIds: z.array(z.string().trim().regex(/^[a-f0-9]{64}$/i)).max(100),
}).strict();

export const ttsPlaybackExportFormatSchema = z.enum(['mp3', 'm4b']);

export const ttsPlaybackExportArtifactCreateSchema = z.object({
  artifactId: z.string().trim().regex(/^[a-f0-9]{8,128}$/i),
  sessionId: z.string().trim().min(1).max(128),
  userId: z.string().trim().min(1).max(256),
  storageUserId: z.string().trim().min(1).max(256),
  documentId: documentIdSchema,
  documentVersion: z.number().int().nonnegative(),
  readerType: z.enum(['pdf', 'epub', 'html']),
  settingsHash: z.string().trim().min(1).max(256),
  settingsJson: z.unknown(),
  planObjectKey: z.string().trim().min(1).max(2048),
  format: ttsPlaybackExportFormatSchema,
  speed: z.number().min(0.5).max(3),
  chapterIndex: z.number().int().nonnegative().optional(),
}).strict();

export const ttsPlaybackExportArtifactResolveSchema = z.object({
  artifactId: z.string().trim().regex(/^[a-f0-9]{8,128}$/i),
  storageUserId: z.string().trim().min(1).max(256),
  documentId: documentIdSchema,
  documentVersion: z.number().int().nonnegative(),
  settingsHash: z.string().trim().min(1).max(256),
  format: ttsPlaybackExportFormatSchema,
  speed: z.number().min(0.5).max(3),
}).strict();

export const pdfResolveSchema = z.object({
  documentId: documentIdSchema,
  namespace: namespaceSchema,
  documentObjectKey: z.string().trim().min(1).max(2048),
  /** The version the reader is pinned to; without one, the newest stored layout. */
  parserVersion: z.string().trim().min(1).max(256).optional(),
});

export const operationParamsSchema = z.object({
  opId: z.string().trim().min(1),
});

export const operationEventsQuerySchema = z.object({
  token: z.string().min(1).max(1_500).optional(),
  sinceEventId: z.union([z.string(), z.number()]).optional(),
});

export const apiErrorResponseSchema = z.object({
  error: z.string(),
}).passthrough();

export const operationErrorSchema = z.object({
  message: z.string(),
  code: z.string().optional(),
});

export const artifactReferenceSchema = z.object({
  objectKey: z.string(),
});

export const pdfLayoutProgressSchema = z.object({
  totalPages: z.number(),
  pagesParsed: z.number(),
  currentPage: z.number().optional(),
  phase: z.enum(['download_model', 'infer', 'merge']),
  downloadedBytes: z.number().optional(),
  totalBytes: z.number().optional(),
});

export const modelComponentProgressSchema = z.object({
  name: z.string(),
  totalBytes: z.number(),
  downloadedBytes: z.number(),
  state: z.enum(['pending', 'downloading', 'verifying', 'ready', 'failed']),
});

export const ttsPlaybackProgressSchema = z.object({
  completedThroughOrdinal: z.number(),
  completedCount: z.number(),
  skippedCount: z.number().optional(),
  plannedCount: z.number(),
  alignedCount: z.number().optional(),
  phase: z.enum(['downloading_model', 'generating', 'checking_cache']).optional(),
  stopReason: z.literal('usage_limit').optional(),
  downloadedBytes: z.number().optional(),
  totalBytes: z.number().optional(),
  modelComponents: z.array(modelComponentProgressSchema).optional(),
});

export const ttsPlaybackExportProgressSchema = z.object({
  phase: z.enum(['assembling', 'transcoding', 'uploading']),
  completedSegments: z.number(),
  plannedSegments: z.number(),
  skippedSegments: z.number().optional(),
});

export const documentConversionProgressSchema = z.object({
  phase: z.enum(['fetching', 'converting', 'uploading']),
});

export const accountExportProgressSchema = z.object({
  phase: z.enum(['assembling', 'uploading']),
  completedFiles: z.number(),
  plannedFiles: z.number(),
});

export const ttsPlaybackExportArtifactMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  artifactId: z.string(),
  sessionId: z.string(),
  storageUserId: z.string(),
  documentId: z.string(),
  documentVersion: z.number(),
  readerType: z.enum(['pdf', 'epub', 'html']),
  settingsHash: z.string(),
  planObjectKey: z.string(),
  format: ttsPlaybackExportFormatSchema,
  speed: z.number(),
  objectKey: z.string(),
  contentType: z.string(),
  byteLength: z.number(),
  generatedSegments: z.number().optional(),
  skippedSegments: z.number().optional(),
  plannedSegments: z.number().optional(),
  chapterIndex: z.number().optional(),
  dispositionFilename: z.string(),
  sourceSessionId: z.string(),
  sourcePlanObjectKey: z.string(),
  status: z.literal('ready'),
  createdAt: z.number(),
});

export const documentPreviewArtifactMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  documentId: z.string(),
  namespace: z.string().nullable(),
  documentType: z.enum(['pdf', 'epub', 'markdown', 'text']),
  sourceObjectKey: z.string(),
  sourceLastModifiedMs: z.number(),
  previewKind: z.literal('card'),
  rendererVersion: z.string(),
  objectKey: z.string(),
  metadataObjectKey: z.string(),
  contentType: z.literal('image/jpeg'),
  width: z.number(),
  height: z.number().nullable(),
  byteLength: z.number(),
  eTag: z.string().nullable(),
  status: z.literal('ready'),
  createdAt: z.number(),
});

export const documentConversionArtifactMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  conversionId: z.string(),
  namespace: z.string().nullable(),
  sourceObjectKey: z.string(),
  sourceLastModifiedMs: z.number(),
  sourceContentType: z.string(),
  sourceEtag: z.string().nullable(),
  converterVersion: z.string(),
  objectKey: z.string(),
  metadataObjectKey: z.string(),
  contentType: z.literal('application/pdf'),
  byteLength: z.number(),
  documentId: z.string(),
  status: z.literal('ready'),
  createdAt: z.number(),
});

export const accountExportArtifactMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  artifactId: z.string(),
  userId: z.string(),
  storageUserId: z.string(),
  namespace: z.string().nullable(),
  exportSchemaVersion: z.number(),
  manifestHash: z.string(),
  manifestObjectKey: z.string(),
  objectKey: z.string(),
  contentType: z.literal('application/zip'),
  byteLength: z.number(),
  dispositionFilename: z.string(),
  status: z.literal('ready'),
  createdAt: z.number(),
});


export const computeOperationSchema = z.object({
  opId: z.string(),
  subject: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('maintenance'), task: maintenanceOperationCreateSchema.shape.task, runId: z.string() }),
    z.object({
      kind: z.literal('pdf_layout'),
      documentId: z.string(),
      namespace: z.string().nullable(),
    }),
    z.object({
      kind: z.literal('tts_playback'),
      documentId: z.string(),
      sessionId: z.string(),
    }),
    z.object({
      kind: z.literal('tts_playback_plan'),
      documentId: z.string(),
      settingsHash: z.string(),
      planSignature: z.string(),
    }),
    z.object({
      kind: z.literal('tts_playback_export'),
      documentId: z.string(),
      artifactId: z.string(),
      format: ttsPlaybackExportFormatSchema,
    }),
    z.object({
      kind: z.literal('document_preview'),
      documentId: z.string(),
      namespace: z.string().nullable(),
      previewKind: z.literal('card'),
    }),
    z.object({
      kind: z.literal('document_conversion'),
      conversionId: z.string(),
      namespace: z.string().nullable(),
    }),
    z.object({
      kind: z.literal('account_export'),
      storageUserId: z.string(),
      namespace: z.string().nullable(),
      artifactId: z.string(),
    }),
    z.object({
      kind: z.literal('email_delivery'),
      deliveryId: z.string(),
    }),
    z.object({
      kind: z.literal('model_download'),
      model: z.literal('kokoro-82m'),
    }),
  ]),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  queuedAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().optional(),
  result: z.unknown().optional(),
  error: operationErrorSchema.optional(),
  timing: z.object({
    queueWaitMs: z.number().optional(),
    s3FetchMs: z.number().optional(),
    computeMs: z.number().optional(),
  }).optional(),
  progress: z.union([
    maintenanceProgressSchema,
    pdfLayoutProgressSchema,
    ttsPlaybackProgressSchema,
    ttsPlaybackExportProgressSchema,
    documentConversionProgressSchema,
    accountExportProgressSchema,
    modelDownloadProgressSchema,
  ]).optional(),
});

export const computeOperationEventSchema = z.object({
  eventId: z.number(),
  snapshot: computeOperationSchema,
});

export const modelStatusSchema = z.object({
  model: z.literal('kokoro-82m'),
  components: z.array(z.object({
    name: z.string(),
    totalBytes: z.number(),
    installedBytes: z.number(),
  })),
  downloading: z.boolean(),
  operation: computeOperationSchema.nullable(),
});

export const modelCancelResultSchema = z.object({ cancelled: z.boolean() });

export const pdfLayoutResolutionSchema = z.object({
  artifact: z.object({ objectKey: z.string(), layoutRevision: z.string().nullable(), parserVersion: z.string() }).nullable(),
  currentParserVersion: z.string(),
  operation: computeOperationSchema.nullable(),
});

export const ttsPlaybackSessionResolutionSchema = z.object({
  sessionId: z.string(),
  session: z.unknown().nullable(),
  operation: computeOperationSchema.nullable(),
  progress: ttsPlaybackProgressSchema.nullable(),
});

const ttsPlaybackSegmentErrorSchema = z.object({
  message: z.string().nullable(),
  code: z.string().nullable(),
});

/** Export progress is read from the cache scope, which outlives any session. */
export const ttsPlaybackExportProgressRequestSchema = z.object({
  storageUserId: z.string().trim().min(1).max(256),
  documentId: documentIdSchema,
  documentVersion: z.number().int().nonnegative(),
  settingsHash: z.string().trim().min(1).max(256),
  planObjectKey: z.string().trim().min(1).max(2048),
}).strict();

/** Completed audio for one cache scope, read without a playback session. */
export const ttsPlaybackCompletedSegmentsSchema = z.object({
  segments: z.array(z.object({
    ordinal: z.number().int().nonnegative(),
    durationMs: z.number().positive(),
  })),
});

/** One document version, whose cached speech settings are listed. */
export const ttsPlaybackCachedVariantsRequestSchema = z.object({
  storageUserId: z.string().trim().min(1).max(256),
  documentId: documentIdSchema,
  documentVersion: z.number().int().nonnegative(),
}).strict();

export const ttsPlaybackCachedVariantsSchema = z.object({
  variants: z.array(z.object({
    settingsHash: z.string(),
    settingsJson: z.unknown(),
    segments: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })),
});

export const ttsPlaybackExportProgressSummarySchema = z.object({
  plannedSegments: z.number(),
  completedSegments: z.number(),
  skippedSegments: z.number(),
  lastSkipError: ttsPlaybackSegmentErrorSchema.nullable(),
  chapters: z.array(z.object({
    index: z.number(),
    title: z.string(),
    spineHref: z.string().nullable(),
    page: z.number().nullable(),
    plannedSegments: z.number(),
    completedSegments: z.number(),
    skippedSegments: z.number(),
    generatingSegments: z.number(),
    durationMs: z.number(),
  })),
});

export const ttsPlaybackSessionCancelSchema = z.object({
  /** The run the caller observed; a newer run is never canceled by a stale stop. */
  generationRunId: z.string().trim().min(1).max(128).nullable(),
}).strict();

export const ttsPlaybackSessionCancelResponseSchema = z.object({
  sessionId: z.string(),
  canceled: z.boolean(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'canceled']).nullable(),
});

export const ttsPlaybackExportArtifactResolutionSchema = z.object({
  artifact: ttsPlaybackExportArtifactMetadataSchema.nullable(),
  operation: computeOperationSchema.nullable(),
});

export const documentPreviewResolutionSchema = z.object({
  artifact: documentPreviewArtifactMetadataSchema.nullable(),
  operation: computeOperationSchema.nullable(),
});

export const documentConversionResolutionSchema = z.object({
  artifact: documentConversionArtifactMetadataSchema.nullable(),
  operation: computeOperationSchema.nullable(),
});

export const accountExportResolutionSchema = z.object({
  artifact: accountExportArtifactMetadataSchema.nullable(),
  operation: computeOperationSchema.nullable(),
});

export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>;
}
