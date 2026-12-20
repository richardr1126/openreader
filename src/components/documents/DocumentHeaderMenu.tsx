'use client';

import type { ReactNode } from 'react';
import toast from 'react-hot-toast';
import {
  BookmarkIcon,
  BookmarksListIcon,
  HighlighterIcon,
  ContentsSearchIcon,
  DotsHorizontalIcon,
  DownloadIcon,
  FileSettingsIcon,
  ListIcon,
  ZoomIcon,
} from '@openreader/ui/icons';
import { UserMenu } from '@/components/auth/UserMenu';
import { useReaderHighlights } from '@/components/reader/ReaderHighlights';
import { ZoomControl, type ZoomSetting } from '@/components/documents/ZoomControl';
import { useConfig } from '@/contexts/ConfigContext';
import { useReaderMenuKeyboardControls } from '@/hooks/audio/usePlaybackKeyboardControls';
import {
  KeyHint,
  PopoverRoot,
  PopoverSurface,
  PopoverTrigger,
  Tooltip,
  cn,
  toolbarButtonStyles,
} from '@openreader/ui';

export interface SentenceBookmarkControl {
  isBookmarked: boolean;
  /** False while there is no current sentence that can be bookmarked. */
  canToggle: boolean;
  onToggle: () => void;
}

/** The reading controls a ready reader adds to its header. */
export interface ReaderHeaderControls {
  contentsOpen: boolean;
  onToggleContents: () => void;
  sentenceBookmark: SentenceBookmarkControl;
  marksOpen: boolean;
  onToggleMarks: () => void;
  zoom: ZoomSetting;
}

interface DocumentHeaderMenuProps {
  /** Without it the document actions show disabled, as while the reader prepares. */
  onOpenSettings?: () => void;
  onOpenAudiobook?: () => void;
  isSettingsOpen?: boolean;
  isAudiobookOpen?: boolean;
  showAudiobookExport?: boolean;
  reader?: ReaderHeaderControls;
}

const moreTooltipIcons = [<ListIcon key="contents" />, <FileSettingsIcon key="settings" />, <BookmarkIcon key="bookmarks" />];

/** ⌘F on Apple platforms, Ctrl+F elsewhere. */
function findShortcut() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘F' : 'Ctrl+F';
}

const key = (label: string, aria = label) => ({ labels: [label], aria });

/** A menu row. Its key shows on screens with room for a keyboard, and is announced through `aria-keyshortcuts` rather than in its name. */
function PanelRow({
  onClick,
  disabled,
  active = false,
  shortcut,
  children,
}: {
  onClick?: () => void;
  disabled?: boolean;
  active?: boolean;
  shortcut?: { labels: string[]; aria: string };
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active || undefined}
      aria-keyshortcuts={shortcut?.aria}
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors duration-fast ease-standard focus:outline-hidden focus-visible:bg-accent-wash focus-visible:text-accent',
        active ? 'bg-accent-wash text-accent' : 'text-foreground hover:bg-accent-wash hover:text-accent',
        'disabled:cursor-not-allowed disabled:bg-transparent disabled:text-faint',
      )}
    >
      {children}
      {shortcut ? <span aria-hidden="true" className="ml-auto hidden gap-1 pl-2 sm:inline-flex">{shortcut.labels.map((label) => <KeyHint key={label}>{label}</KeyHint>)}</span> : null}
    </button>
  );
}

/**
 * The reader header's one menu. Rows above the first divider open a side
 * panel and stay marked while it is open; below it are the bookmark and
 * highlight actions and zoom. Only the account sits beside it, and moves
 * into it on phones.
 */
export function DocumentHeaderMenu({
  onOpenSettings,
  onOpenAudiobook,
  isSettingsOpen = false,
  isAudiobookOpen = false,
  showAudiobookExport,
  reader,
}: DocumentHeaderMenuProps) {
  const savedHighlights = useReaderHighlights();
  const disabled = !onOpenSettings;
  const showExport = showAudiobookExport && (onOpenAudiobook || disabled);
  // The single-key shortcuts follow the playback keys' switch; ⌘F is always on.
  const { playbackShortcuts } = useConfig();
  const keys = !!reader && playbackShortcuts;
  const toggleBookmark = () => {
    if (!reader) return;
    const saved = !reader.sentenceBookmark.isBookmarked;
    reader.sentenceBookmark.onToggle();
    toast(saved ? 'Bookmark saved' : 'Bookmark removed', { id: 'reader-bookmark' });
  };
  useReaderMenuKeyboardControls(keys, {
    contents: reader?.onToggleContents,
    marks: reader?.onToggleMarks,
    bookmark: reader?.sentenceBookmark.canToggle ? toggleBookmark : undefined,
    settings: onOpenSettings,
    exportAudiobook: showExport ? onOpenAudiobook : undefined,
    zoomIn: reader && reader.zoom.value < reader.zoom.max ? reader.zoom.onIncrease : undefined,
    zoomOut: reader && reader.zoom.value > reader.zoom.min ? reader.zoom.onDecrease : undefined,
  });

  return (
    <div className="flex items-center gap-1.5 sm:gap-2">
      {/* The menu keeps its place, disabled, until the reader is ready. */}
      <PopoverRoot>
        {({ open, close }) => (
          <>
            <Tooltip label="More" icons={moreTooltipIcons}>
              <PopoverTrigger
                aria-label="Menu"
                disabled={!reader}
                className={toolbarButtonStyles({ active: open ? 'true' : 'false' })}
              >
                <DotsHorizontalIcon aria-hidden="true" className="h-4 w-4" />
              </PopoverTrigger>
            </Tooltip>
            <PopoverSurface flush placement="bottom end" className="w-60">
              <div className="p-1">
                {reader ? (
                  <PanelRow onClick={() => { reader.onToggleContents(); close(); }} active={reader.contentsOpen}
                    shortcut={keys
                      ? { labels: ['C', findShortcut()], aria: 'C Meta+F Control+F' }
                      : { labels: [findShortcut()], aria: 'Meta+F Control+F' }}>
                    <ContentsSearchIcon aria-hidden="true" className="h-4 w-4" />
                    Contents
                  </PanelRow>
                ) : null}
                {reader ? (
                  <PanelRow onClick={() => { reader.onToggleMarks(); close(); }} active={reader.marksOpen} shortcut={keys ? key('⇧B', 'Shift+B') : undefined}>
                    <BookmarksListIcon aria-hidden="true" className="h-4 w-4" />
                    Bookmarks and highlights
                  </PanelRow>
                ) : null}
                <PanelRow onClick={() => { onOpenSettings?.(); close(); }} disabled={disabled} active={isSettingsOpen} shortcut={keys ? key(',') : undefined}>
                  <FileSettingsIcon aria-hidden="true" className="h-4 w-4" />
                  Reader settings
                </PanelRow>
                {showExport ? (
                  <PanelRow onClick={() => { onOpenAudiobook?.(); close(); }} disabled={disabled} active={isAudiobookOpen} shortcut={keys ? key('E') : undefined}>
                    <DownloadIcon aria-hidden="true" className="h-4 w-4" />
                    Export audiobook
                  </PanelRow>
                ) : null}
              </div>

              {reader ? (
                <>
                  <div className="border-t border-line-soft p-1">
                    <PanelRow
                      onClick={() => { reader.sentenceBookmark.onToggle(); close(); }}
                      disabled={!reader.sentenceBookmark.canToggle}
                      shortcut={keys ? key('B') : undefined}
                    >
                      <BookmarkIcon aria-hidden="true" filled={reader.sentenceBookmark.isBookmarked} className="h-4 w-4" />
                      {reader.sentenceBookmark.isBookmarked ? 'Remove bookmark' : 'Save bookmark'}
                    </PanelRow>
                    <PanelRow disabled={!savedHighlights.canHighlightCurrent} onClick={() => { savedHighlights.toggleCurrentSentence(); close(); }}
                      shortcut={keys ? key('H') : undefined}>
                      <HighlighterIcon aria-hidden="true" className="h-4 w-4" />
                      {savedHighlights.currentHighlighted ? 'Remove highlighting from current passage' : 'Highlight current passage'}
                    </PanelRow>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-line-soft py-1 pl-3 pr-1.5 text-xs text-foreground">
                    <span className="flex items-center gap-2">
                      <ZoomIcon aria-hidden="true" className="h-4 w-4 text-soft" />
                      Zoom
                    </span>
                    <ZoomControl {...reader.zoom} shortcuts={keys} />
                  </div>
                </>
              ) : null}

              {/* Empty on desktop installs, where there is no account menu. */}
              <div className="flex justify-center border-t border-line-soft p-1.5 empty:hidden sm:hidden">
                <UserMenu />
              </div>
            </PopoverSurface>
          </>
        )}
      </PopoverRoot>

      <div className="hidden items-center sm:flex">
        <UserMenu />
      </div>
    </div>
  );
}
