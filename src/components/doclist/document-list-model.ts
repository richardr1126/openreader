import type { ServerFolder } from '@/hooks/useFolders';
import type { BaseDocument, DocumentListDocument } from '@/types/documents';
import type { DocumentListSummary } from '@/types/document-list-api';

export type DocumentListCounts = { all: number; pdf: number; epub: number; html: number };

/** The kind a reader sees: text documents are stored as `html` but shown as Text, as in the sidebar. */
export function documentKindLabel(type: DocumentListDocument['type']): string {
  return type === 'html' ? 'Text' : type.toUpperCase();
}

export function suggestFolderName(
  doc1: DocumentListDocument,
  doc2: DocumentListDocument,
  date = new Date(),
): string {
  const words1 = doc1.name.toLowerCase().split(/[\s\-_.]+/);
  const words2 = doc2.name.toLowerCase().split(/[\s\-_.]+/);
  const common = words1.filter((word) => words2.includes(word));
  const significant = common.find((word) => word.length >= 3);
  if (significant) {
    if (significant === 'pdf') return 'PDFs';
    if (significant === 'epub') return 'EPUBs';
    if (significant === 'txt' || significant === 'md') return 'Documents';
    return significant.charAt(0).toUpperCase() + significant.slice(1);
  }
  return `Folder ${date.toISOString().slice(0, 10)}`;
}


/** Project server-sorted rows and global counts into the existing Finder views. */
export function deriveDocumentListModel(
  documents: BaseDocument[],
  serverFolders: ServerFolder[],
  summary?: DocumentListSummary,
) {
  const folders = serverFolders.map(folder => ({
    id: folder.id, name: folder.name, count: summary?.byFolder[folder.id] ?? 0,
  }));
  const folderNameById = Object.fromEntries(folders.map(folder => [folder.id, folder.name]));
  const pdf = summary?.byType.pdf ?? 0;
  const epub = summary?.byType.epub ?? 0;
  const html = summary?.byType.html ?? 0;
  return {
    visibleDocuments: documents,
    folders,
    folderNameById,
    counts: { all: pdf + epub + html, pdf, epub, html },
    visibleCount: summary?.total ?? 0,
    visibleBytes: summary?.bytes ?? 0,
  };
}
