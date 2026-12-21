'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRunsUnderBars } from '@/hooks/useRunsUnderBars';
import { useDrag, useDrop } from 'react-dnd';
import type { DocumentListDocument } from '@/types/documents';
import { PDFIcon, EPUBIcon, FileIcon } from '@openreader/ui/icons';
import { DocumentPreview } from '@/components/doclist/DocumentPreview';
import { coverTiltHandlers } from '@/components/doclist/cover-tilt';
import { useTheme } from '@/contexts/ThemeContext';
import { formatDocumentSize } from '@/components/doclist/formatSize';
import { ButtonLink } from '@/components/ButtonLink';
import { DocumentActionsMenu } from '../DocumentActionsMenu';
import { documentKindLabel } from '../document-list-model';
import { readingPercent } from '../ReadingProgressBar';
import type { DocumentActions } from '../document-actions';
import { LoadMoreOnScroll, type LibraryPaging } from './LoadMoreOnScroll';
import { SelectCheck } from '../SelectCheck';
import { useDocumentSelection } from '../dnd/DocumentSelectionContext';
import { DND_DOCUMENT, documentIdentityKey, type DocumentDragItem } from '../dnd/dndTypes';

interface GalleryViewProps {
  documents: DocumentListDocument[];
  folderNameById?: Record<string, string>;
  actions: DocumentActions;
  onMergeIntoFolder: (sources: DocumentListDocument[], target: DocumentListDocument) => void;
  /** An announcement at the top of the scroll, so it scrolls away under the top bar. */
  banner?: ReactNode;
  paging: LibraryPaging;
}

function formatDateTime(value: number | undefined): string {
  if (!value || !Number.isFinite(value) || value <= 0) return 'Never';
  return new Date(value).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatProgress(doc: DocumentListDocument): string {
  if (!doc.readingProgress) return 'Not started';
  const percent = readingPercent(doc);
  return percent === null ? 'In progress' : `${percent}%`;
}

function KindIcon({ doc, className }: { doc: DocumentListDocument; className: string }) {
  if (doc.type === 'pdf') return <PDFIcon className={className} />;
  if (doc.type === 'epub') return <EPUBIcon className={className} />;
  return <FileIcon className={className} />;
}

function GalleryThumb({
  doc,
  active,
  onClick,
  onMergeIntoFolder,
}: {
  doc: DocumentListDocument;
  active: boolean;
  onClick: () => void;
  onMergeIntoFolder: (sources: DocumentListDocument[], target: DocumentListDocument) => void;
}) {
  const selection = useDocumentSelection();
  const over = useTheme().tileNames === 'over';
  const isSelected = selection.isSelected(doc);
  const isInFolder = Boolean(doc.folderId);
  const didDragRef = useRef(false);

  const [{ isDragging }, dragRef] = useDrag<DocumentDragItem, void, { isDragging: boolean }>(() => ({
    type: DND_DOCUMENT,
    item: () => {
      const sel = selection.getSelectedDocs();
      const dragging = isSelected && sel.length > 1 ? sel : [doc];
      if (!isSelected) selection.replace([doc]);
      return {
        items: dragging.map(({ id, type }) => ({ id, type })),
        docs: dragging,
        fromFolderId: doc.folderId,
      };
    },
    // A mouse drag ending on the same thumb is followed by a click. Flag the drag
    // so the click handler can ignore it; clear on the next macrotask in case the
    // drag ended elsewhere (no click fires).
    end: () => {
      didDragRef.current = true;
      setTimeout(() => { didDragRef.current = false; }, 0);
    },
    collect: (m) => ({ isDragging: m.isDragging() }),
  }), [doc, isSelected, selection]);

  const [{ isOver, canDrop }, dropRef] = useDrop<DocumentDragItem, void, { isOver: boolean; canDrop: boolean }>(() => ({
    accept: DND_DOCUMENT,
    canDrop: (item) => !isInFolder && !item.items.some((it) => documentIdentityKey(it) === documentIdentityKey(doc)),
    drop: (item) => onMergeIntoFolder(item.docs, doc),
    collect: (m) => ({ isOver: m.isOver({ shallow: true }), canDrop: m.canDrop() }),
  }), [doc, isInFolder, onMergeIntoFolder]);

  const setRefs = (node: HTMLDivElement | null) => {
    dragRef(node);
    dropRef(node);
  };

  return (
    <div
      ref={setRefs}
      data-doc-tile
      onClick={(e) => {
        if (didDragRef.current) {
          didDragRef.current = false;
          return;
        }
        // While anything is selected a click keeps selecting instead of focusing the thumb.
        if (e.shiftKey || e.metaKey || e.ctrlKey || selection.selectionSize > 0) {
          selection.select(doc, { shift: e.shiftKey, meta: !e.shiftKey });
          return;
        }
        onClick();
      }}
      aria-current={active ? 'true' : undefined}
      aria-selected={isSelected}
      {...(over ? coverTiltHandlers : {})}
      className={
        'group relative w-[98px] sm:w-[110px] shrink-0 cursor-pointer rounded-md overflow-hidden bg-surface snap-start ' +
        // iOS: suppress the long-press link preview/callout and selection magnifier so the
        // long-press is handed to the touch DnD backend instead of the native preview.
        'select-none [-webkit-touch-callout:none] ' +
        (over
          ? 'cover-tilt shadow-[0_0_0_1px_var(--glass-line)] ' +
            (active
              ? '-translate-y-0.5 shadow-[0_0_0_1px_var(--glass-line),var(--glass-shadow)] '
              : 'hover:-translate-y-0.5 hover:shadow-[0_0_0_1px_var(--glass-line),var(--glass-shadow)] ') +
            // Outlines, since the card's own shadow would hide a ring.
            (isSelected ? 'outline-2 outline-accent' : active || (isOver && canDrop) ? 'outline-2 outline-accent-line' : '')
          : 'border transition duration-base ease-standard ' +
            (active
              ? 'border-accent-line shadow-elev-2 -translate-y-px'
              : 'border-line hover:border-accent-line hover:-translate-y-px hover:shadow-elev-2') +
            (isSelected ? ' ring-2 ring-accent' : '') +
            (isOver && canDrop ? ' border-accent-line' : '')) +
        (isDragging ? ' opacity-50' : '')
      }
      title={doc.name}
    >
      <div className={`aspect-3/4 bg-surface ${over ? 'cover-tilt-image' : ''}`}>
        <DocumentPreview doc={doc} />
      </div>
      <SelectCheck
        checked={isSelected}
        selectionActive={selection.selectionSize > 0}
        label={`Select ${doc.name}`}
        onToggle={() => selection.toggle(doc)}
        overCover
        className="absolute left-1.5 top-1.5 z-10"
      />
      <div
        className={
          over
            ? 'glass-pane glass-clear absolute! inset-x-1 bottom-1 z-10 rounded-sm px-1.5 py-1'
            : 'px-2 py-1.5 flex items-center gap-1.5 border-t transition-colors duration-base ' +
              (active ? 'bg-surface-sunken border-accent-line' : 'bg-surface border-line')
        }
      >
        {!over && <KindIcon
          doc={doc}
          className={
            'w-3 h-3 shrink-0 transition-colors duration-base ' +
            (active ? 'text-accent' : 'text-soft')
          }
        />}
        <span
          className={
            (over
              ? 'block truncate text-[10px] leading-tight ' +
                (active || isSelected ? 'font-semibold text-foreground' : 'text-foreground')
              : 'truncate text-[10px] leading-none transition-colors duration-base ' +
                (active ? 'text-accent font-medium' : 'text-foreground'))
          }
        >
          {doc.name}
        </span>
      </div>
    </div>
  );
}

export function GalleryView({
  documents,
  folderNameById,
  actions,
  onMergeIntoFolder,
  banner,
  paging,
}: GalleryViewProps) {
  const { setVisibleOrder } = useDocumentSelection();
  const railRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useRunsUnderBars(scrollRef);
  const [activeDocumentKey, setActiveDocumentKey] = useState<string | null>(null);
  const documentKeys = useMemo(
    () => documents.map((document) => documentIdentityKey(document)),
    [documents],
  );
  const activeIdx = Math.max(0, activeDocumentKey ? documentKeys.indexOf(activeDocumentKey) : 0);
  const activeDoc = documents[activeIdx];
  const openHref = activeDoc ? `/${activeDoc.type}/${encodeURIComponent(activeDoc.id)}` : null;

  useEffect(() => {
    setVisibleOrder(documents);
  }, [documents, setVisibleOrder]);

  // A removed active document hands focus to the first one.
  if (activeDocumentKey && !documentKeys.includes(activeDocumentKey)) {
    setActiveDocumentKey(documentKeys[0] ?? null);
  }

  // Another order starts again from its first document. A further page keeps the place.
  const previousKeys = useRef<string[]>([]);
  useEffect(() => {
    const previous = previousKeys.current;
    previousKeys.current = documentKeys;
    if (railRef.current && previous.some((key, index) => key !== documentKeys[index])) railRef.current.scrollLeft = 0;
  }, [documentKeys]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (documents.length === 0) return;
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (document.querySelector('dialog[open], [role="menu"], [role="listbox"]')) return;
      const target = e.target as HTMLElement;
      if (target?.closest('input, textarea, select, button, a, [contenteditable], [role="slider"], [role="radio"], [role="separator"]')) return;
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const index = Math.min(documentKeys.length - 1, Math.max(0, activeIdx + (e.key === 'ArrowRight' ? 1 : -1)));
        setActiveDocumentKey(documentKeys[index]);
        railRef.current?.children[index]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        const doc = activeDoc;
        if (doc) {
          e.preventDefault();
          actions.onDelete([doc]);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeDoc, activeIdx, documentKeys, documents.length, actions]);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div ref={scrollRef} className="flex-1 min-h-0 flex flex-col overflow-y-auto bg-surface-sunken pt-(--header-inset)">
        {banner}
        <div className="flex-1 flex items-center justify-center p-3 sm:p-6">
        {activeDoc ? (
          <div className="w-full max-w-[920px] flex flex-col md:flex-row items-center md:items-start justify-center gap-4 md:gap-6">
            <div className="flex flex-col items-center gap-3 w-[180px] sm:w-[260px] md:w-[320px] shrink-0">
              <div className="cover-tilt relative w-full aspect-3/4 rounded-lg overflow-hidden border border-line shadow-elev-2" {...coverTiltHandlers}>
                <div className="cover-tilt-image h-full">
                  <DocumentPreview key={`${activeDoc.type}-${activeDoc.id}-${activeDoc.lastModified}`} doc={activeDoc} />
                </div>
              </div>
              <div className="text-center">
                <h2 className="text-[14px] font-semibold text-foreground truncate max-w-[320px]">
                  {activeDoc.name}
                </h2>
                {activeDoc.author && (
                  <p className="text-[12px] text-soft truncate max-w-[320px]">{activeDoc.author}</p>
                )}
                <p className="text-[11px] text-soft">
                  {documentKindLabel(activeDoc.type)} • {formatDocumentSize(activeDoc.size)}
                </p>
              </div>
              <div className="flex gap-2">
                <ButtonLink href={openHref || '/app'} prefetch={false} variant="primary" size="sm">
                  Open
                </ButtonLink>
                <DocumentActionsMenu doc={activeDoc} actions={actions} size="sm" className="border border-line" />
              </div>
            </div>
            <dl className="w-full max-w-[280px] sm:max-w-[360px] md:max-w-[340px] grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md border border-line bg-surface px-3 py-2 text-[11px] md:self-center">
              <dt className="text-soft">Type</dt>
              <dd className="text-foreground text-right">{documentKindLabel(activeDoc.type)}</dd>
              <dt className="text-soft">Size</dt>
              <dd className="text-foreground text-right tabular-nums">{formatDocumentSize(activeDoc.size)}</dd>
              <dt className="text-soft">Progress</dt>
              <dd className="text-foreground text-right tabular-nums">{formatProgress(activeDoc)}</dd>
              <dt className="text-soft">Last opened</dt>
              <dd className="text-foreground text-right">{formatDateTime(activeDoc.recentlyOpenedAt)}</dd>
              <dt className="text-soft">Last modified</dt>
              <dd className="text-foreground text-right">{formatDateTime(activeDoc.lastModified)}</dd>
              {activeDoc.folderId && (
                <>
                  <dt className="text-soft">Folder</dt>
                  <dd className="text-foreground text-right truncate" title={folderNameById?.[activeDoc.folderId] ?? activeDoc.folderId}>
                    {folderNameById?.[activeDoc.folderId] ?? activeDoc.folderId}
                  </dd>
                </>
              )}
            </dl>
          </div>
        ) : (
          <p className="text-[12px] text-soft">No documents to show</p>
        )}
        </div>
      </div>

      <div className="shrink-0 border-t border-line-soft bg-linear-to-b from-surface to-surface-sunken">
        <div
          ref={railRef}
          className="flex gap-2.5 overflow-x-auto pl-4 pr-3 pt-2.5 pb-1.5 snap-x snap-proximity scroll-pl-4 sm:scroll-pl-5 scroll-pr-3 sm:scroll-pr-4"
        >
          {documents.map((doc, i) => (
            <GalleryThumb
              key={`${doc.type}-${doc.id}`}
              doc={doc}
              active={i === activeIdx}
              onClick={() => setActiveDocumentKey(documentIdentityKey(doc))}
              onMergeIntoFolder={onMergeIntoFolder}
            />
          ))}
          <LoadMoreOnScroll paging={paging} className="min-w-14" />
        </div>
      </div>
    </div>
  );
}
