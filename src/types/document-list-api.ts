import type { BaseDocument, DocumentType, SortBy, SortDirection } from './documents';

export const DOCUMENT_SORT_FIELDS = ['id', 'name', 'type', 'date', 'size', 'author', 'opened', 'added'] as const;
export type DocumentSortField = (typeof DOCUMENT_SORT_FIELDS)[number];
export const DOCUMENT_TYPES = ['pdf', 'epub', 'html', 'docx'] as const satisfies readonly DocumentType[];

export type LibraryQuery = {
  sort: SortBy;
  direction: SortDirection;
  q: string;
  status: 'any' | 'reading' | 'unread';
  sidebar: string;
};

export type DocumentListSummary = {
  total: number;
  bytes: number;
  byType: Record<string, number>;
  byFolder: Record<string, number>;
};

export type DocumentListPage = {
  data: BaseDocument[];
  nextCursor: string | null;
  sort?: DocumentSortField;
  summary?: DocumentListSummary;
};
