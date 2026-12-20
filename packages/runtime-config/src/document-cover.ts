/**
 * Where a document's cover is stored and which browser address it has, shared
 * by the app that serves covers and the worker that makes them. PDF and EPUB
 * covers keep their released file name. Markdown and text covers carry a
 * revision: raising it makes only those covers again, as the old file is no
 * longer the one either side looks for.
 */
export const TEXT_COVER_REVISION = 2;

export function isTextCoverType(type: string): boolean {
  return type === 'html' || type === 'markdown' || type === 'text';
}

export function documentCoverFileName(type: string, width = 400): string {
  return isTextCoverType(type) ? `text-card-r${TEXT_COVER_REVISION}-${width}.jpg` : `card-${width}.jpg`;
}

/** Names one version of a cover in its address, so a browser never shows a replaced one. */
export function documentCoverVersion(doc: { type: string; lastModified: number }): string {
  return isTextCoverType(doc.type) ? `${doc.lastModified}-r${TEXT_COVER_REVISION}` : String(doc.lastModified);
}
