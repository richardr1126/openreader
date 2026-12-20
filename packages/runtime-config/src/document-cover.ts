/**
 * Where a document's cover is stored and which browser address it has, shared
 * by the app that serves covers and the worker that makes them. PDF and EPUB
 * covers keep their released file name. Markdown and text covers carry a
 * revision: raising it makes only those covers again, as the old file is no
 * longer the one either side looks for.
 */
export const TEXT_COVER_REVISION = 3;

export function isTextCoverType(type: string): boolean {
  return type === 'html' || type === 'markdown' || type === 'text';
}

/**
 * A cover's width in pixels. The largest place one is shown, the gallery, is
 * 320 CSS pixels wide, so 640 stays sharp on a high-density screen. PDF and
 * EPUB covers keep the width they were released with.
 */
export function documentCoverWidth(type: string): number {
  return isTextCoverType(type) ? 640 : 400;
}

export function documentCoverFileName(type: string, width = documentCoverWidth(type)): string {
  return isTextCoverType(type) ? `text-card-r${TEXT_COVER_REVISION}-${width}.jpg` : `card-${width}.jpg`;
}

/** Names one version of a cover in its address, so a browser never shows a replaced one. */
export function documentCoverVersion(doc: { type: string; lastModified: number }): string {
  return isTextCoverType(doc.type) ? `${doc.lastModified}-r${TEXT_COVER_REVISION}` : String(doc.lastModified);
}
