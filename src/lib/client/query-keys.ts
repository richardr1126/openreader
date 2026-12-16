export const queryKeys = {
  clonedVoicesRoot: (sessionId: string) => ['cloned-voices', sessionId] as const,
  clonedVoices: (sessionId: string, providerRef: string, model: string) => ['cloned-voices', sessionId, providerRef, model] as const,
  openRouterModels: () => ['openrouter-speech-models'] as const,
  browserExtensionDownloads: () => ['browser-extension-downloads'] as const,
  documents: (sessionId: string) => ['documents', sessionId] as const,
  documentPreview: (documentId: string, type: string, lastModified: number) => (
    ['document-preview', documentId, type, lastModified] as const
  ),
  readerBootstraps: () => ['reader-bootstrap'] as const,
  readerBootstrap: (sessionId: string, documentId: string) => ['reader-bootstrap', sessionId, documentId] as const,
  readerDocumentSource: (sessionId: string, documentId: string, contentVersion: string) => (
    ['reader-document-source', sessionId, documentId, contentVersion] as const
  ),
  documentBookmarks: (sessionId: string, documentId: string) => ['document-bookmarks', sessionId, documentId] as const,
  libraryDocuments: (sessionId: string) => ['documents', sessionId, 'library'] as const,
  preferences: (sessionId: string) => ['preferences', sessionId] as const,
  onboarding: (sessionId: string) => ['onboarding', sessionId] as const,
  folders: (sessionId: string) => ['folders', sessionId] as const,
  narrationStorageCapabilities: () => ['narration-storage-capabilities'] as const,
  sharedProviders: (sessionId: string) => ['tts-shared-providers', sessionId] as const,
  ttsVoices: (sessionId: string, providerRef: string, model: string) => ['tts-voices', sessionId, providerRef, model] as const,
  /** Every document's cached voices, for a change that can alter which audio a voice reuses. */
  allCachedVoices: () => ['cached-voices'] as const,
  cachedVoices: (sessionId: string, documentId: string) => ['cached-voices', sessionId, documentId] as const,
  claimCounts: (sessionId: string) => ['claim-counts', sessionId] as const,
  computeLimits: (sessionId: string) => ['compute-limits', sessionId] as const,
  storageUsage: (sessionId: string) => ['storage-usage', sessionId] as const,
  documentStorageUsage: (sessionId: string, documentId: string, settingsKey: string) => (
    ['storage-usage', sessionId, 'document', documentId, settingsKey] as const
  ),
  libraryStorageUsage: (sessionId: string) => ['storage-usage', sessionId, 'library'] as const,
  adminRoot: (sessionId: string) => ['admin', sessionId] as const,
  admin: (sessionId: string, scope: string) => ['admin', sessionId, scope] as const,
  // Changelog is public/global content, so it is keyed by URL rather than session.
  changelogManifest: (manifestUrl: string) => ['changelog', 'manifest', manifestUrl] as const,
  changelogReleaseBody: (manifestUrl: string, bodyPath: string) => ['changelog', 'body', manifestUrl, bodyPath] as const,
  // A static asset that only changes with a deploy.
  acknowledgements: () => ['acknowledgements'] as const,
};
