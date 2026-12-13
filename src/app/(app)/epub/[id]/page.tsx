'use client';

import { useParams } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EPUBViewer } from '@/components/views/EPUBViewer';
import {
  ReaderShell,
  type ReaderRendererProps,
} from '@/components/reader/ReaderShell';
import { DocumentSettings } from '@/components/documents/DocumentSettings';
import { ReaderHeaderActions } from '@/components/reader/ReaderHeader';
import { useTTS } from "@/contexts/TTSContext";
import TTSPlayer from '@/components/player/TTSPlayer';
import { DocumentHeaderMenu } from '@/components/documents/DocumentHeaderMenu';
import { AudiobookExportModal } from '@/components/AudiobookExportModal';
import { VoiceSidebar } from '@/components/player/VoiceSidebar';
import { useFeatureFlag } from '@/contexts/RuntimeConfigContext';
import { mergeDocumentSettings } from '@/lib/shared/document-settings';
import { DEFAULT_DOCUMENT_SETTINGS } from '@/types/document-settings';
import { useEpubDocument } from './useEpubDocument';
import { useReaderAppearance } from '@/contexts/ReaderAppearanceContext';
import { PlanTextReader } from '@/components/views/HTMLViewer';
import { ReaderPager, ReaderPosition, ReadingProgress } from '@/components/reader/ReaderNavigator';
import { ReaderHighlightsProvider } from '@/components/reader/ReaderHighlights';
import { ReaderNavigationSidebars, isReaderNavigationPanel, type ReaderNavigationPanel } from '@/components/reader/ReaderNavigationSidebars';
import { useDocumentBookmarks } from '@/hooks/useDocumentBookmarks';

export default function EPUBPage() {
  const { id } = useParams();
  const routeDocumentId = typeof id === 'string' ? id : undefined;

  return (
    <ReaderShell documentId={routeDocumentId} readerType="epub" renderer={EpubReader} />
  );
}

function EpubReader({
  payload,
  document: sourceDocument,
  bootstrap,
  rendererReady,
  headerActions,
  onReady,
  onError,
}: ReaderRendererProps<'epub'>) {
  const canExportAudiobook = useFeatureFlag('enableAudiobookExport');
  const routeDocumentId = payload.documentId;
  const epubState = useEpubDocument(sourceDocument, payload.initialPosition);
  const {
    currDocName,
    isPlaybackReady,
    failPlacement,
    metadataLanguage,
  } = epubState;
  const { sentences } = useTTS();
  const documentSettings = mergeDocumentSettings(
    DEFAULT_DOCUMENT_SETTINGS,
    payload.settings,
  );
  const language = documentSettings.language ?? 'auto';
  const { presentation: { showsLayout: readerShowsLayout } } = useReaderAppearance();
  const [activeSidebar, setActiveSidebar] = useState<null | 'settings' | 'audiobook' | 'voice' | ReaderNavigationPanel>(null);
  const { sentenceBookmark } = useDocumentBookmarks(routeDocumentId);
  const navigationPanel = isReaderNavigationPanel(activeSidebar) ? activeSidebar : null;
  const toggleNavigationPanel = useCallback((panel: ReaderNavigationPanel) => {
    setActiveSidebar((prev) => prev === panel ? null : panel);
  }, []);
  const [containerHeight, setContainerHeight] = useState<string | null>(null);
  // A floating player overlays the reader, which runs to the bottom and keeps
  // its text above the bar; a docked player sits below it.
  const playerRef = useRef<HTMLDivElement>(null);
  const [playerInset, setPlayerInset] = useState(0);
  const { typography, book } = useReaderAppearance();
  const padPct = typography.readingWidth;
  const [widthError, setWidthError] = useState<string | null>(null);
  const setWidth = (width: number) => {
    setWidthError(null);
    void book?.update({ typography: { ...book.settings.typography, readingWidth: width } })
      .catch((error: Error) => setWidthError(error.message));
  };
  const [maxPadPx, setMaxPadPx] = useState<number>(0);
  const didInitPadPctRef = useRef(false);
  const handleRendererError = useCallback((error: Error) => {
    if (!rendererReady) failPlacement(error);
    onError(error);
  }, [failPlacement, onError, rendererReady]);

  // Compute available height = viewport - header, less a docked player bar
  useLayoutEffect(() => {
    const compute = () => {
      const header = document.querySelector('[data-app-header]') as HTMLElement | null;
      const ttsbar = document.querySelector('[data-app-ttsbar]') as HTMLElement | null;
      const headerH = header ? header.getBoundingClientRect().height : 0;
      const ttsH = ttsbar ? ttsbar.getBoundingClientRect().height : 0;
      const overlaid = playerRef.current !== null && getComputedStyle(playerRef.current).position === 'absolute';
      const vh = window.innerHeight;
      const h = Math.max(0, vh - headerH - (overlaid ? 0 : ttsH));
      if (h > 0) {
        setContainerHeight(`${h}px`);
      }
      setPlayerInset(overlaid ? Math.ceil(ttsH) : 0);

      // compute max horizontal padding while preserving a minimum readable width,
      // but still allow some padding on small screens
      const vw = window.innerWidth;
      const desiredMin = 640; // target readable min width
      const minContent = Math.min(desiredMin, Math.max(320, vw - 32));
      const maxPad = Math.max(0, Math.floor((vw - minContent) / 2));
      setMaxPadPx(maxPad);
    };
    compute();
    const settleT1 = window.setTimeout(compute, 0);
    const settleT2 = window.setTimeout(compute, 120);
    window.addEventListener('resize', compute);
    return () => {
      window.removeEventListener('resize', compute);
      window.clearTimeout(settleT1);
      window.clearTimeout(settleT2);
    };
  }, [rendererReady, activeSidebar]);

  // Nudge EPUB renderer to reflow on horizontal padding changes
  useEffect(() => {
    // Some EPUB renderers listen to window resize; emit a synthetic event only
    // for user-driven pad changes. Skipping initial mount avoids startup races
    // that can interrupt first-play TTS requests in tests/browsers like Firefox.
    if (!didInitPadPctRef.current) {
      didInitPadPctRef.current = true;
      return;
    }
    window.dispatchEvent(new Event('resize'));
  }, [padPct]);

  return (
    <ReaderHighlightsProvider documentId={routeDocumentId} enabled={rendererReady}>
      <ReaderHeaderActions target={headerActions}>
        {rendererReady ? (
          <div className="flex items-center gap-3">
            <DocumentHeaderMenu
              onOpenSettings={() => setActiveSidebar((prev) => prev === 'settings' ? null : 'settings')}
              onOpenAudiobook={() => setActiveSidebar((prev) => prev === 'audiobook' ? null : 'audiobook')}
              isSettingsOpen={activeSidebar === 'settings'}
              isAudiobookOpen={activeSidebar === 'audiobook'}
              showAudiobookExport={canExportAudiobook}
              reader={{
                contentsOpen: navigationPanel === 'contents',
                onToggleContents: () => toggleNavigationPanel('contents'),
                sentenceBookmark,
                onViewBookmarks: () => setActiveSidebar('bookmarks'),
                onViewHighlights: () => setActiveSidebar('highlights'),
                zoom: {
                  value: padPct,
                  onIncrease: () => setWidth(Math.min(padPct + 10, 100)),
                  onDecrease: () => setWidth(Math.max(padPct - 10, 40)),
                  min: 40,
                  max: 100,
                },
              }}
            />
          </div>
        ) : null}
      </ReaderHeaderActions>
      {widthError && <p role="alert">{widthError}</p>}
      <div className="relative flex flex-col overflow-hidden" style={{ height: containerHeight ?? 0 }}>
        {epubState.currDocData && containerHeight !== null ? (
          <div
            id="main-content"
            tabIndex={-1}
            className={rendererReady ? 'min-h-0 w-full flex-1' : 'min-h-0 w-full flex-1 opacity-0 pointer-events-none'}
            aria-hidden={!rendererReady}
            style={readerShowsLayout
              ? { paddingLeft: `${Math.round(maxPadPx * ((100 - padPct) / 60))}px`, paddingRight: `${Math.round(maxPadPx * ((100 - padPct) / 60))}px` }
              : { paddingBottom: playerInset }}
          >
            {readerShowsLayout ? (
              <EPUBViewer
                className="h-full"
                bottomInset={playerInset}
                epubState={epubState}
                onError={handleRendererError}
                onReady={onReady}
              />
            ) : (
              <PlanTextReader className="h-full" readerType="epub" onReady={onReady} onError={onError} />
            )}
          </div>
        ) : null}
      </div>
      {canExportAudiobook && rendererReady && (
        <AudiobookExportModal
          isOpen={activeSidebar === 'audiobook'}
          setIsOpen={(isOpen) => setActiveSidebar((prev) => isOpen ? 'audiobook' : (prev === 'audiobook' ? null : prev))}
          onChangeVoice={() => setActiveSidebar('voice')}
          documentType="epub"
          documentId={routeDocumentId || ''}
        />
      )}
      <div ref={playerRef} className="z-30 sm:absolute sm:inset-x-0 sm:bottom-0 sm:docked-player:static">
      <TTSPlayer isPlaybackReady={isPlaybackReady} hasReadableContent={sentences.length > 0} documentTitle={currDocName || payload.document.name} onOpenVoicePanel={() => setActiveSidebar('voice')}
        navigator={readerShowsLayout ? (
          <ReaderPager
            unit="section"
            onPrevious={() => epubState.handleLocationChanged('prev')}
            onNext={() => epubState.handleLocationChanged('next')}
            position={typeof epubState.currDocPage === 'number' && epubState.currDocPages !== undefined
              ? <ReaderPosition current={epubState.currDocPage} total={epubState.currDocPages} />
              : null}
          />
        ) : <ReadingProgress />}
      />
      </div>
      <VoiceSidebar
        isOpen={activeSidebar === 'voice'}
        onClose={() => setActiveSidebar((prev) => (prev === 'voice' ? null : prev))}
      />
      <ReaderNavigationSidebars
        open={rendererReady ? navigationPanel : null}
        onClose={() => setActiveSidebar(null)}
        outline={payload.plan.outline ?? []}
        documentTitle={currDocName || payload.document.name}
        documentId={routeDocumentId}
      />
      <DocumentSettings
        epub
        isOpen={rendererReady && activeSidebar === 'settings'}
        setIsOpen={(isOpen) => setActiveSidebar((prev) => isOpen ? 'settings' : (prev === 'settings' ? null : prev))}
        documentId={routeDocumentId || ''}
        language={language}
        detectedLanguage={metadataLanguage ?? payload.document.language}
        onLanguageChange={(nextLanguage) => {
          void bootstrap.updateSettings({
            ...documentSettings,
            schemaVersion: 1,
            language: nextLanguage,
          });
        }}
      />
    </ReaderHighlightsProvider>
  );
}
