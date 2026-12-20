'use client';

import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import toast from 'react-hot-toast';
import { useTTS } from '@/contexts/TTSContext';
import { useDocumentBookmarks } from '@/hooks/useDocumentBookmarks';
import { ReaderSidebarShell } from '@/components/reader/ReaderSidebarShell';
import { useReaderHighlights } from '@/components/reader/ReaderHighlights';
import { useFindKeyboardControl } from '@/hooks/audio/usePlaybackKeyboardControls';
import { Button, IconButton, Input, SearchField, SegmentedControl } from '@openreader/ui';
import { PencilIcon, SearchIcon } from '@openreader/ui/icons';
import { TrashIcon } from '@/components/doclist/window/finderIcons';
import { formatBookmarkAge, highlightText, highlightsToMarkdown } from '@/lib/client/reader/bookmarks';
import { resolveReadingPositionOrdinal } from '@/lib/shared/reading-position';
import type { DocumentBookmark } from '@/types/bookmarks';
import {
  BOOK_SEARCH_RESULT_LIMIT,
  buildBookSearchIndex,
  searchBookIndex,
} from '@/lib/shared/book-search';
import {
  chapterIndexForOrdinal,
  deriveChapters,
  type OutlineEntry,
} from '@openreader/tts/chapters';

export type ReaderNavigationPanel = 'contents' | 'bookmarks' | 'highlights';

export function isReaderNavigationPanel(value: string | null): value is ReaderNavigationPanel {
  return value === 'contents' || value === 'bookmarks' || value === 'highlights';
}

/**
 * Contents (with find in book at its top), and bookmarks and highlights as
 * the two tabs of one panel, for every reader. Each resolves to a
 * worker-plan ordinal and seeks through the same command as tapping a
 * sentence, so none creates a playback session or moves the view
 * independently of the playback cursor.
 */
export function ReaderNavigationSidebars({
  open,
  onClose,
  outline,
  documentTitle,
  documentId,
  onShow,
}: {
  open: ReaderNavigationPanel | null;
  onClose: () => void;
  outline: readonly OutlineEntry[];
  documentTitle: string;
  documentId: string;
  /** Present once the reader is ready: switches tabs, and ⌘F / Ctrl+F opens contents with Find in book focused. */
  onShow?: (panel: ReaderNavigationPanel) => void;
}) {
  const findId = useId();
  const focusFind = useRef(false);
  useFindKeyboardControl(onShow && (() => {
    if (open === 'contents') {
      document.getElementById(findId)?.focus();
      return;
    }
    focusFind.current = true;
    onShow('contents');
  }));
  // A request the panel did not take (the user chose something while it slid in) ends when it closes.
  useEffect(() => {
    if (open !== 'contents') focusFind.current = false;
  }, [open]);
  const takeFindFocus = () => {
    if (!focusFind.current) return null;
    focusFind.current = false;
    return document.getElementById(findId);
  };
  return (
    <>
      <ReaderSidebarShell
        isOpen={open === 'contents'}
        onClose={onClose}
        ariaLabel="Contents"
        title="Contents"
        panelClassName="w-full sm:w-[24rem]"
        bodyClassName="flex-1 min-h-0 flex flex-col"
        initialFocus={takeFindFocus}
      >
        <ContentsPanel outline={outline} documentTitle={documentTitle} onChoose={onClose} findId={findId} />
      </ReaderSidebarShell>
      <ReaderSidebarShell
        isOpen={open === 'bookmarks' || open === 'highlights'}
        onClose={onClose}
        ariaLabel="Bookmarks and highlights"
        title="Bookmarks and highlights"
        panelClassName="w-full sm:w-[24rem]"
        bodyClassName="flex-1 min-h-0 flex flex-col"
      >
        <div className="border-b border-line-soft px-4 py-3">
          <SegmentedControl
            ariaLabel="Show"
            value={open === 'highlights' ? 'highlights' : 'bookmarks'}
            onChange={(panel) => onShow?.(panel)}
            options={[{ value: 'bookmarks', label: 'Bookmarks' }, { value: 'highlights', label: 'Highlights' }]}
            className="grid-cols-2"
          />
        </div>
        {open === 'highlights' ? (
          <HighlightsPanel documentId={documentId} documentTitle={documentTitle} />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
            <BookmarksPanel documentId={documentId} />
          </div>
        )}
      </ReaderSidebarShell>
    </>
  );
}

function ContentsList({
  outline,
  documentTitle,
  onChoose,
}: {
  outline: readonly OutlineEntry[];
  documentTitle: string;
  onChoose: () => void;
}) {
  const { playbackSegments, currentSentenceOrdinal, skipToOrdinal } = useTTS();
  const chapters = useMemo(
    () => deriveChapters(playbackSegments, outline, documentTitle),
    [documentTitle, outline, playbackSegments],
  );
  const currentIndex = chapterIndexForOrdinal(chapters, currentSentenceOrdinal);
  const currentRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: 'center' });
  }, []);

  if (chapters.length === 0) {
    return <p className="px-2 py-4 text-xs text-soft">Contents appear once the document is prepared.</p>;
  }
  return (
    <ol className="space-y-0.5" aria-label="Chapters">
      {chapters.map((chapter, index) => {
        const isCurrent = index === currentIndex;
        return (
          <li key={`${chapter.startOrdinal}-${index}`}>
            <button
              ref={isCurrent ? currentRef : undefined}
              type="button"
              aria-current={isCurrent ? 'true' : undefined}
              onClick={() => {
                skipToOrdinal(chapter.startOrdinal);
                onChoose();
              }}
              style={{ paddingLeft: `${0.5 + chapter.depth * 0.875}rem` }}
              className={`w-full rounded-md py-1.5 pr-2 text-left text-sm transition-colors duration-fast ${
                isCurrent ? 'bg-accent-wash text-accent font-medium' : 'text-foreground hover:bg-surface-sunken'
              }`}
            >
              <span className="line-clamp-2">{chapter.title}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** Chapters, replaced by find-in-book matches while the field holds a query. */
function ContentsPanel({
  outline,
  documentTitle,
  onChoose,
  findId,
}: {
  outline: readonly OutlineEntry[];
  documentTitle: string;
  onChoose: () => void;
  findId: string;
}) {
  const { playbackSegments, skipToOrdinal } = useTTS();
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const trimmed = deferredQuery.trim();
  const searching = trimmed.length > 0;
  // Built on the first query of an open panel; the panel unmounts when closed.
  const index = useMemo(
    () => (searching ? buildBookSearchIndex(playbackSegments) : null),
    [playbackSegments, searching],
  );
  const { results, truncated } = useMemo(
    () => (index ? searchBookIndex(index, deferredQuery, BOOK_SEARCH_RESULT_LIMIT) : { results: [], truncated: false }),
    [deferredQuery, index],
  );

  return (
    <>
      <div className="border-b border-line-soft px-4 py-3">
        <SearchField
          id={findId}
          aria-label="Find in book"
          placeholder="Find in book"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query) {
              event.stopPropagation();
              setQuery('');
            }
          }}
          icon={<SearchIcon className="h-3.5 w-3.5" />}
        />
        {searching ? (
          <p className="mt-1.5 text-xs text-soft" aria-live="polite">
            {results.length === 0
              ? 'No matches'
              : truncated
                ? `First ${results.length} matches`
                : `${results.length} ${results.length === 1 ? 'match' : 'matches'}`}
          </p>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {searching ? (
          <ol className="space-y-0.5" aria-label="Search results">
            {results.map((result) => (
              <li key={result.id}>
                <button
                  type="button"
                  onClick={() => skipToOrdinal(result.ordinal)}
                  className="w-full rounded-md px-2 py-1.5 text-left text-xs leading-relaxed text-soft transition-colors duration-fast hover:bg-surface-sunken"
                >
                  {result.snippet.slice(0, result.matchStart)}
                  <mark className="rounded-sm bg-accent-wash px-0.5 text-accent">
                    {result.snippet.slice(result.matchStart, result.matchEnd)}
                  </mark>
                  {result.snippet.slice(result.matchEnd)}
                </button>
              </li>
            ))}
          </ol>
        ) : (
          <ContentsList outline={outline} documentTitle={documentTitle} onChoose={onChoose} />
        )}
      </div>
    </>
  );
}

function BookmarksPanel({ documentId }: { documentId: string }) {
  const { playbackSegments, skipToOrdinal } = useTTS();
  const { bookmarks, isLoading, isError, rename, remove } = useDocumentBookmarks(documentId);
  // Ages are relative to when the panel opened; it remounts on every open.
  const [now] = useState(() => Date.now());

  const seek = (bookmark: DocumentBookmark) => {
    const ordinal = resolveReadingPositionOrdinal(playbackSegments, bookmark);
    if (ordinal === null || !skipToOrdinal(ordinal)) {
      toast.error('This bookmark is not in the prepared document yet.');
    }
  };

  if (isLoading) return <p className="px-2 py-4 text-xs text-soft">Loading bookmarks…</p>;
  if (isError && bookmarks.length === 0) {
    return <p className="px-2 py-4 text-xs text-soft">Bookmarks could not be loaded.</p>;
  }
  if (bookmarks.length === 0) {
    return (
      <p className="px-2 py-4 text-xs leading-relaxed text-soft">
        No bookmarks yet. Choose Save bookmark from the ⋯ menu to save this location. Bookmarks do not color the text.
      </p>
    );
  }
  return (
    <ol className="space-y-0.5" aria-label="Bookmarks">
      {bookmarks.map((bookmark) => (
        <BookmarkRow
          key={bookmark.id}
          bookmark={bookmark}
          age={formatBookmarkAge(bookmark.createdAtMs, now)}
          onSeek={() => seek(bookmark)}
          onRename={(label) => rename({ id: bookmark.id, label })}
          onDelete={() => remove(bookmark.id)}
        />
      ))}
    </ol>
  );
}

function BookmarkRow({
  bookmark,
  age,
  onSeek,
  onRename,
  onDelete,
}: {
  bookmark: DocumentBookmark;
  age: string;
  onSeek: () => void;
  onRename: (label: string | null) => void;
  onDelete: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const name = bookmark.label || bookmark.snippet || 'Bookmark';

  const commit = () => {
    if (draft === null) return;
    const label = draft.trim() || null;
    setDraft(null);
    if (label !== bookmark.label) onRename(label);
  };

  return (
    <li className="group flex items-start gap-1 rounded-md hover:bg-surface-sunken">
      {draft !== null ? (
        <div className="flex-1 px-2 py-1.5">
          <Input
            autoFocus
            controlSize="sm"
            aria-label="Bookmark name"
            placeholder={bookmark.snippet}
            value={draft}
            maxLength={200}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commit();
              if (event.key === 'Escape') {
                event.stopPropagation();
                setDraft(null);
              }
            }}
            className="w-full"
          />
        </div>
      ) : (
        <button
          type="button"
          onClick={onSeek}
          aria-label={name}
          className="min-w-0 flex-1 px-2 py-1.5 text-left transition-colors duration-fast"
        >
          {bookmark.label ? (
            <span className="block truncate text-sm font-medium text-foreground">{bookmark.label}</span>
          ) : null}
          <span className={`line-clamp-2 text-xs leading-relaxed ${bookmark.label ? 'text-soft' : 'text-foreground'}`}>
            {bookmark.snippet}
          </span>
          <span className="mt-0.5 block text-[11px] text-faint">{age}</span>
        </button>
      )}
      {draft === null ? (
        <div className="flex shrink-0 items-center gap-0.5 py-1.5 pr-1">
          <IconButton
            tone="ghost"
            size="sm"
            aria-label={`Rename bookmark ${name}`}
            title="Rename"
            onClick={() => setDraft(bookmark.label ?? '')}
          >
            <PencilIcon aria-hidden="true" className="h-3.5 w-3.5" />
          </IconButton>
          <IconButton
            tone="danger"
            size="sm"
            aria-label={`Delete bookmark ${name}`}
            title="Delete"
            onClick={onDelete}
          >
            <TrashIcon aria-hidden="true" className="h-3.5 w-3.5" />
          </IconButton>
        </div>
      ) : null}
    </li>
  );
}

function HighlightsPanel({ documentId, documentTitle }: { documentId: string; documentTitle: string }) {
  const { playbackSegments, skipToOrdinal } = useTTS();
  const { highlights: placed, unplacedHighlights: unplaced, isLoading, isError, remove } = useDocumentBookmarks(documentId);
  const { unavailableIds } = useReaderHighlights();
  const highlights = placed.filter((entry) => !unavailableIds.has(entry.highlight.id));
  const unplacedHighlights = unplaced + placed.length - highlights.length;

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(highlightsToMarkdown(documentTitle, playbackSegments, highlights));
      // A partial copy says what it left out rather than reporting success.
      if (unplacedHighlights > 0) {
        toast(`Copied ${highlights.length} highlights; ${unplacedHighlights} couldn’t be found in the text`);
      } else {
        toast.success('Highlights copied as Markdown');
      }
    } catch {
      toast.error('Could not copy highlights');
    }
  };

  let body: ReactNode;
  if (isLoading) body = <p className="px-2 py-4 text-xs text-soft">Loading highlights…</p>;
  else if (isError && highlights.length === 0) body = <p className="px-2 py-4 text-xs text-soft">Highlights could not be loaded.</p>;
  else if (highlights.length === 0 && unplacedHighlights > 0) {
    body = <p className="px-2 py-4 text-xs text-soft">Saved highlights are unavailable in this version of the text.</p>;
  } else if (highlights.length === 0) {
    body = (
      <p className="px-2 py-4 text-xs leading-relaxed text-soft">
        No highlights yet. Select text and choose Highlight to save a passage. You can copy saved highlights as Markdown.
      </p>
    );
  } else {
    body = (
      <ol className="space-y-0.5" aria-label="Highlights">
        {highlights.map((entry) => {
          const text = highlightText(playbackSegments, entry);
          return (
            <li key={entry.highlight.id} className="group flex items-start gap-1 rounded-md hover:bg-surface-sunken">
              <button
                type="button"
                onClick={() => skipToOrdinal(entry.start)}
                className="min-w-0 flex-1 border-l-2 border-[var(--reader-mark-color,#facc15)] px-2 py-1.5 text-left text-xs leading-relaxed text-foreground"
              >
                {text || entry.highlight.snippet}
              </button>
              <div className="shrink-0 py-1.5 pr-1">
                <IconButton
                  tone="danger"
                  size="sm"
                  aria-label={`Delete highlight ${entry.highlight.snippet}`}
                  title="Delete"
                  onClick={() => remove(entry.highlight.id)}
                >
                  <TrashIcon aria-hidden="true" className="h-3.5 w-3.5" />
                </IconButton>
              </div>
            </li>
          );
        })}
      </ol>
    );
  }

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">{body}</div>
      {unplacedHighlights > 0 ? <p role="status" className="px-4 py-2 text-xs text-soft">
        {unplacedHighlights} saved {unplacedHighlights === 1 ? 'highlight could' : 'highlights could'} not be located in this version of the text. They remain saved.
      </p> : null}
      {highlights.length > 0 ? (
        <div className="border-t border-line-soft px-4 py-3">
          <Button size="sm" className="w-full" onClick={() => { void copyAll(); }}>
            Copy all as Markdown
          </Button>
        </div>
      ) : null}
    </>
  );
}
