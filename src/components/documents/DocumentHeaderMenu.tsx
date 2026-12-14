'use client';

import type { ReactNode } from 'react';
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
import {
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
  onViewBookmarks: () => void;
  onViewHighlights: () => void;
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

function PanelRow({
  onClick,
  disabled,
  active = false,
  className,
  keyShortcuts,
  children,
}: {
  onClick?: () => void;
  disabled?: boolean;
  active?: boolean;
  className?: string;
  /** Announced through `aria-keyshortcuts`; a visible hint stays out of the name. */
  keyShortcuts?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active || undefined}
      aria-keyshortcuts={keyShortcuts}
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors duration-fast ease-standard focus:outline-hidden focus-visible:bg-accent-wash focus-visible:text-accent',
        active ? 'bg-accent-wash text-accent' : 'text-foreground hover:bg-accent-wash hover:text-accent',
        'disabled:cursor-not-allowed disabled:bg-transparent disabled:text-faint',
        className,
      )}
    >
      {children}
    </button>
  );
}

/**
 * The reader header's one menu: the panels (contents, document settings,
 * audiobook export), bookmarks and highlights, and zoom. Only the account
 * sits beside it, and moves into it on phones.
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
                  <PanelRow onClick={() => { reader.onToggleContents(); close(); }} active={reader.contentsOpen} keyShortcuts="Meta+F Control+F">
                    <ContentsSearchIcon aria-hidden="true" className="h-4 w-4" />
                    <span className="flex-1 text-left">Contents</span>
                    <kbd aria-hidden="true" className="hidden font-sans text-[11px] text-faint sm:inline">{findShortcut()}</kbd>
                  </PanelRow>
                ) : null}
                <PanelRow onClick={() => { onOpenSettings?.(); close(); }} disabled={disabled} active={isSettingsOpen}>
                  <FileSettingsIcon aria-hidden="true" className="h-4 w-4" />
                  Reader settings
                </PanelRow>
                {showExport ? (
                  <PanelRow onClick={() => { onOpenAudiobook?.(); close(); }} disabled={disabled} active={isAudiobookOpen}>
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
                    >
                      <BookmarkIcon aria-hidden="true" filled={reader.sentenceBookmark.isBookmarked} className="h-4 w-4" />
                      {reader.sentenceBookmark.isBookmarked ? 'Remove bookmark' : 'Save bookmark'}
                    </PanelRow>
                    <PanelRow onClick={() => { reader.onViewBookmarks(); close(); }}>
                      <BookmarksListIcon aria-hidden="true" className="h-4 w-4" />
                      View bookmarks
                    </PanelRow>
                    <PanelRow onClick={() => { reader.onViewHighlights(); close(); }}>
                      <HighlighterIcon aria-hidden="true" className="h-4 w-4" />
                      View highlights
                    </PanelRow>
                    <PanelRow disabled={!savedHighlights.canHighlightCurrent} onClick={() => { savedHighlights.toggleCurrentSentence(); close(); }}>
                      <HighlighterIcon aria-hidden="true" className="h-4 w-4" />
                      {savedHighlights.currentHighlighted ? 'Remove highlighting from current passage' : 'Highlight current passage'}
                    </PanelRow>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-line-soft py-1 pl-3 pr-1.5 text-xs text-foreground">
                    <span className="flex items-center gap-2">
                      <ZoomIcon aria-hidden="true" className="h-4 w-4 text-soft" />
                      Zoom
                    </span>
                    <ZoomControl {...reader.zoom} />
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
