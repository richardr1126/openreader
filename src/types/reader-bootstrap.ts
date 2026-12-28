import type { DocumentSettings } from '@/types/document-settings';
import type { BaseDocument } from '@/types/documents';
import type { ReadingPosition } from '@/lib/shared/reading-position';
import type { TtsPlaybackPlan } from '@/lib/shared/playback-plan';
import type { ParsedPdfDocument } from '@/types/parsed-pdf';
import type { ReaderType } from '@/types/user-state';
import type { TtsPlaybackPlanPayload, TtsPlaybackSeekLayout } from '@/lib/client/api/tts';

/** Non-secret execution settings and their matching durable audio view. */
export type ReaderPlaybackPreparation = {
  request: TtsPlaybackPlanPayload;
  seekLayout: TtsPlaybackSeekLayout;
};

export type ReaderBootstrapProgress = {
  kind: 'pdf-parse';
  phase: 'queued' | 'downloading-model' | 'parsing' | 'merging';
  pagesParsed: number;
  totalPages: number;
  downloadedBytes?: number;
  totalBytes?: number;
};

export type ReaderBootstrapRestart = {
  /** The parse the reader waits for; without one it reloads once the layout is ready. */
  operationId?: string;
  progress?: ReaderBootstrapProgress;
};

type ReaderPayloadBase<T extends ReaderType> = {
  documentId: string;
  readerType: T;
  document: BaseDocument & { type: T };
  settings: DocumentSettings;
  plan: TtsPlaybackPlan;
  playback: ReaderPlaybackPreparation;
  /** The saved playback cursor, resolved against `plan` by the client. */
  initialPosition: ReadingPosition | null;
};

export type PdfReaderPayload = ReaderPayloadBase<'pdf'> & {
  parsedDocument: ParsedPdfDocument;
  /** A newer page layout exists that this reader has not taken or dismissed. */
  layoutUpdateAvailable: boolean;
};

export type ReaderPayload =
  | PdfReaderPayload
  | ReaderPayloadBase<'epub'>
  | ReaderPayloadBase<'html'>;

/** A conditional repair applies to exactly the operation snapshot that failed. */
export type ReaderCacheRepair = { operationId: string; updatedAt: number };

export type ReaderBootstrapResult =
  | { status: 'pending'; progress?: ReaderBootstrapProgress; operationId?: string }
  | { status: 'ready'; payload: ReaderPayload }
  | { status: 'error'; message: string; retryable: boolean; notFound?: boolean; code?: string; cacheRepair?: ReaderCacheRepair };
