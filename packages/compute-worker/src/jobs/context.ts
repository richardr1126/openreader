import type { WorkerGenerationSettings } from '@openreader/runtime-config/compute-limit-broker';
import type { ArtifactStorage, ParsedPdfArtifactStorage } from '../infrastructure/storage';
import type { TtsPlaybackStorage } from '../playback/storage';

export interface JobHandlerContext {
  storage: ArtifactStorage;
  playbackStorage?: TtsPlaybackStorage;
  pdfTimeoutMs: number;
  whisperTimeoutMs?: number;
  pdfHardCapMs: number;
  ttsPlaybackSegmentTimeoutMs: number;
  getGenerationSettings?: () => WorkerGenerationSettings;
  s3Prefix: string;
  logger?: { warn(data: unknown, message?: string): void; info?(data: unknown, message?: string): void };
  acquireProviderCapacity?: (input: {
    providerRef: string;
    characters: number;
    signal?: AbortSignal;
    /** Called if the held slot's lease is lost; the request must stop. */
    onLost?: () => void;
  }) => Promise<() => Promise<void>>;
  getProviderMaxConcurrent?: (providerRef: string) => number | null;
  coolDownProviderCapacity?: (providerRef: string, retryAfterSeconds: number) => Promise<void>;
}

export type PdfLayoutJobContext = JobHandlerContext & { storage: ParsedPdfArtifactStorage };
