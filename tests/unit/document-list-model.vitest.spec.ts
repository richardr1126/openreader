import { expect, test } from 'vitest';
import { deriveDocumentListModel, documentKindLabel, suggestFolderName } from '../../src/components/doclist/document-list-model';
import type { BaseDocument } from '../../src/types/documents';

const document = (name: string): BaseDocument => ({ id: name, name, type: 'html', size: 10, lastModified: 100 });

test('preserves server order and uses summary totals for even a partial page', () => {
  const docs = ['Zebra', 'Alpha'].map(document);
  const folders = [{ id: 'reading', name: 'Reading', position: 0, createdAt: 0, updatedAt: 0 }];
  const model = deriveDocumentListModel(docs, folders, {
    total: 17, bytes: 300, byType: { pdf: 8, html: 27, epub: 3 }, byFolder: { reading: 23 },
  });
  expect(model.visibleDocuments).toEqual(docs);
  expect(model.folders).toEqual([{ id: 'reading', name: 'Reading', count: 23 }]);
  expect(model.counts).toEqual({ all: 38, pdf: 8, html: 27, epub: 3 });
  expect(model.visibleCount).toBe(17);
  expect(model.visibleBytes).toBe(300);
});

test('suggests a shared significant word or a deterministic dated fallback', () => {
  expect(suggestFolderName(document('Project Notes.pdf'), document('Project Brief.pdf'))).toBe('Project');
  expect(suggestFolderName(document('One.pdf'), document('Two.epub'), new Date('2026-07-18T12:00:00Z'))).toBe('Folder 2026-07-18');
});

test('names text documents Text, as the sidebar does, rather than their stored html type', () => {
  expect(documentKindLabel('html')).toBe('Text');
  expect(documentKindLabel('pdf')).toBe('PDF');
  expect(documentKindLabel('epub')).toBe('EPUB');
});
