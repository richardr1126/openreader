'use client';

import { useParams } from "next/navigation";
import { useState } from 'react';
import toast from 'react-hot-toast';
import { HTMLViewer } from '@/components/views/HTMLViewer';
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
import { useHtmlDocument } from './useHtmlDocument';
import { ReaderHighlightsProvider } from '@/components/reader/ReaderHighlights';
import { ReaderNavigationSidebars, isReaderNavigationPanel, type ReaderNavigationPanel } from '@/components/reader/ReaderNavigationSidebars';
import { useDocumentBookmarks } from '@/hooks/useDocumentBookmarks';
import { ReadingProgress } from '@/components/reader/ReaderNavigator';
import { useReaderAppearance } from '@/contexts/ReaderAppearanceContext';
import { TYPOGRAPHY_RANGES } from '@/lib/shared/reader-appearance';

export default function HTMLPage() {
  const { id } = useParams();
  const routeDocumentId = typeof id === 'string' ? id : undefined;

  return (
    <ReaderShell documentId={routeDocumentId} readerType="html" renderer={HtmlReader} />
  );
}

function HtmlReader({
  payload,
  document: sourceDocument,
  bootstrap,
  rendererReady,
  headerActions,
  onReady,
  onError,
}: ReaderRendererProps<'html'>) {
  const canExportAudiobook = useFeatureFlag('enableAudiobookExport');
  const routeDocumentId = payload.documentId;
  const htmlState = useHtmlDocument(sourceDocument);
  const {
    currDocData,
    currDocName,
    isPlaybackReady,
    blocks,
    isTxt,
  } = htmlState;
  const {
    sentences,
  } = useTTS();
  const documentSettings = mergeDocumentSettings(
    DEFAULT_DOCUMENT_SETTINGS,
    payload.settings,
  );
  const language = documentSettings.language ?? 'auto';
  const [activeSidebar, setActiveSidebar] = useState<null | 'settings' | 'audiobook' | 'voice' | ReaderNavigationPanel>(null);
  const { sentenceBookmark } = useDocumentBookmarks(routeDocumentId);
  // The menu's zoom is the reader's saved width, the same value as
  // Appearance's Reading width.
  const { typography: { readingWidth }, book } = useReaderAppearance();
  const [widthMin, widthMax, widthStep] = TYPOGRAPHY_RANGES.readingWidth;
  const setReadingWidth = (width: number) => {
    void book?.update({ typography: { ...book.settings.typography, readingWidth: width } })
      .catch(() => toast.error('Could not save the reading width.'));
  };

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
                contentsOpen: activeSidebar === 'contents',
                onToggleContents: () => setActiveSidebar((prev) => prev === 'contents' ? null : 'contents'),
                sentenceBookmark,
                marksOpen: activeSidebar === 'bookmarks' || activeSidebar === 'highlights',
                onToggleMarks: () => setActiveSidebar((prev) => prev === 'bookmarks' || prev === 'highlights' ? null : 'bookmarks'),
                zoom: {
                  value: readingWidth,
                  onIncrease: () => setReadingWidth(Math.min(readingWidth + widthStep, widthMax)),
                  onDecrease: () => setReadingWidth(Math.max(readingWidth - widthStep, widthMin)),
                  min: widthMin,
                  max: widthMax,
                },
              }}
            />
          </div>
        ) : null}
      </ReaderHeaderActions>
      {/* The reader takes the whole viewport; the top bar and player lie over it. */}
      <div className="relative flex h-(--app-height) flex-col overflow-hidden">
        {currDocData !== undefined ? (
          <div
            id="main-content"
            tabIndex={-1}
            className={rendererReady ? 'min-h-0 w-full flex-1' : 'min-h-0 w-full flex-1 opacity-0 pointer-events-none'}
            aria-hidden={!rendererReady}
          >
            <HTMLViewer
              className="h-full"
              blocks={blocks}
              format={isTxt ? 'text' : 'markdown'}
              onReady={onReady}
              onError={onError}
            />
          </div>
        ) : null}
      </div>
      {canExportAudiobook && rendererReady && (
        <AudiobookExportModal
          isOpen={activeSidebar === 'audiobook'}
          setIsOpen={(isOpen) => setActiveSidebar((prev) => isOpen ? 'audiobook' : (prev === 'audiobook' ? null : prev))}
          onChangeVoice={() => setActiveSidebar('voice')}
          documentType="html"
          documentId={routeDocumentId}
        />
      )}
      {rendererReady && (
        <TTSPlayer isPlaybackReady={isPlaybackReady} hasReadableContent={sentences.length > 0} documentTitle={currDocName || payload.document.name} onOpenVoicePanel={() => setActiveSidebar('voice')} navigator={<ReadingProgress />} />
      )}
      <VoiceSidebar
        isOpen={activeSidebar === 'voice'}
        onClose={() => setActiveSidebar((prev) => (prev === 'voice' ? null : prev))}
      />
      <ReaderNavigationSidebars
        open={rendererReady && isReaderNavigationPanel(activeSidebar) ? activeSidebar : null}
        onClose={() => setActiveSidebar(null)}
        onShow={rendererReady ? setActiveSidebar : undefined}
        outline={payload.plan.outline ?? []}
        documentTitle={currDocName || payload.document.name}
        documentId={routeDocumentId}
      />
      <DocumentSettings
        html
        isOpen={rendererReady && activeSidebar === 'settings'}
        setIsOpen={(isOpen) => setActiveSidebar((prev) => isOpen ? 'settings' : (prev === 'settings' ? null : prev))}
        documentId={routeDocumentId}
        language={language}
        detectedLanguage={payload.document.language}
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
