import { describe, expect, test } from 'vitest';
import type { DocumentListState } from '../../src/types/documents';
import {
  normalizeDocumentListState,
  serializeDocumentListState,
} from '../../src/components/doclist/document-list-preferences';

describe('document-list preferences', () => {
  test('normalizes missing fields and the former grid view', () => {
    expect(normalizeDocumentListState({
      sortBy: 'date',
      sortDirection: 'desc',
      viewMode: 'grid',
    })).toEqual({
      sortBy: 'date',
      sortDirection: 'desc',
      iosBannerDismissed: false,
      browserExtensionBannerDismissed: false,
      newLookBannerDismissed: false,
      viewMode: 'icons',
      iconSize: 'md',
      sidebarWidth: 220,
      sidebarFilter: 'all',
      sidebarCollapsed: false,
    });
  });

  test('serializes only the current preference contract', () => {
    const stored = {
      sortBy: 'name',
      sortDirection: 'asc',
      iosBannerDismissed: true,
      viewMode: 'list',
      iconSize: 'lg',
      sidebarWidth: 280,
      sidebarFilter: 'folder:reading',
      sidebarCollapsed: true,
      folders: [{ id: 'obsolete' }],
      collapsedFolders: ['obsolete'],
    } as DocumentListState;

    expect(serializeDocumentListState(normalizeDocumentListState(stored))).toEqual({
      sortBy: 'name',
      sortDirection: 'asc',
      iosBannerDismissed: true,
      viewMode: 'list',
      iconSize: 'lg',
      sidebarWidth: 280,
      sidebarFilter: 'folder:reading',
      sidebarCollapsed: true,
    });
  });

  test('keeps the new author and recently-opened sorts and drops unknown sort keys', () => {
    expect(normalizeDocumentListState({ sortBy: 'author', sortDirection: 'asc' }).sortBy).toBe('author');
    expect(normalizeDocumentListState({ sortBy: 'opened', sortDirection: 'desc' }).sortBy).toBe('opened');
    expect(normalizeDocumentListState({
      sortBy: 'rating',
      sortDirection: 'asc',
    } as unknown as DocumentListState).sortBy).toBe('name');
  });

  test('keeps browser extension and iOS banner dismissals independent', () => {
    const state = normalizeDocumentListState({
      sortBy: 'name', sortDirection: 'asc', browserExtensionBannerDismissed: true,
    });
    expect(state.iosBannerDismissed).toBe(false);
    expect(state.newLookBannerDismissed).toBe(false);
    expect(serializeDocumentListState(state).browserExtensionBannerDismissed).toBe(true);
    expect(serializeDocumentListState({ ...state, newLookBannerDismissed: true }).newLookBannerDismissed).toBe(true);
  });
});
