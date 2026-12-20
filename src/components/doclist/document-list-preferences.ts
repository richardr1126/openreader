import type {
  DocumentListState,
  IconSize,
  SidebarFilter,
  SortBy,
  SortDirection,
  ViewMode,
} from '@/types/documents';

export type NormalizedDocumentListState = {
  sortBy: SortBy;
  sortDirection: SortDirection;
  iosBannerDismissed: boolean;
  browserExtensionBannerDismissed: boolean;
  newLookBannerDismissed: boolean;
  viewMode: ViewMode;
  iconSize: IconSize;
  sidebarWidth: number;
  sidebarFilter: SidebarFilter;
  sidebarCollapsed: boolean;
};

export const DEFAULT_DOCUMENT_LIST_STATE: NormalizedDocumentListState = {
  sortBy: 'name',
  sortDirection: 'asc',
  iosBannerDismissed: false,
  browserExtensionBannerDismissed: false,
  newLookBannerDismissed: false,
  viewMode: 'icons',
  iconSize: 'md',
  sidebarWidth: 220,
  sidebarFilter: 'all',
  sidebarCollapsed: false,
};

const SORT_KEYS: readonly SortBy[] = ['name', 'type', 'date', 'size', 'author', 'opened'];

function normalizeSortBy(stored: DocumentListState['sortBy'] | undefined): SortBy {
  return stored && SORT_KEYS.includes(stored) ? stored : DEFAULT_DOCUMENT_LIST_STATE.sortBy;
}

function normalizeViewMode(stored: DocumentListState['viewMode']): ViewMode {
  if (stored === 'list' || stored === 'gallery') return stored;
  return 'icons';
}

export function normalizeDocumentListState(
  stored: DocumentListState | undefined | null,
): NormalizedDocumentListState {
  return {
    sortBy: normalizeSortBy(stored?.sortBy),
    sortDirection: stored?.sortDirection ?? DEFAULT_DOCUMENT_LIST_STATE.sortDirection,
    iosBannerDismissed:
      stored?.iosBannerDismissed ?? DEFAULT_DOCUMENT_LIST_STATE.iosBannerDismissed,
    browserExtensionBannerDismissed: stored?.browserExtensionBannerDismissed === true,
    newLookBannerDismissed: stored?.newLookBannerDismissed === true,
    viewMode: normalizeViewMode(stored?.viewMode),
    iconSize: stored?.iconSize ?? DEFAULT_DOCUMENT_LIST_STATE.iconSize,
    sidebarWidth: stored?.sidebarWidth ?? DEFAULT_DOCUMENT_LIST_STATE.sidebarWidth,
    sidebarFilter: stored?.sidebarFilter ?? DEFAULT_DOCUMENT_LIST_STATE.sidebarFilter,
    sidebarCollapsed: stored?.sidebarCollapsed ?? DEFAULT_DOCUMENT_LIST_STATE.sidebarCollapsed,
  };
}

export function serializeDocumentListState(
  state: NormalizedDocumentListState,
): DocumentListState {
  return {
    sortBy: state.sortBy,
    sortDirection: state.sortDirection,
    iosBannerDismissed: state.iosBannerDismissed,
    ...(state.browserExtensionBannerDismissed ? { browserExtensionBannerDismissed: true } : {}),
    ...(state.newLookBannerDismissed ? { newLookBannerDismissed: true } : {}),
    viewMode: state.viewMode,
    iconSize: state.iconSize,
    sidebarWidth: state.sidebarWidth,
    sidebarFilter: state.sidebarFilter,
    sidebarCollapsed: state.sidebarCollapsed,
  };
}
