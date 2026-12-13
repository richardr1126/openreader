'use client';

import Link from 'next/link';
import { useRef } from 'react';
import { useDrag, useDrop, type DragSourceMonitor } from 'react-dnd';
import { PDFIcon, EPUBIcon, FileIcon } from '@openreader/ui/icons';
import type { DocumentListDocument, IconSize } from '@/types/documents';
import { DocumentPreview } from '@/components/doclist/DocumentPreview';
import { formatDocumentSize } from '@/components/doclist/formatSize';
import { DocumentActionsMenu } from '../DocumentActionsMenu';
import { ReadingProgressBar } from '../ReadingProgressBar';
import type { DocumentActions } from '../document-actions';
import { SelectCheck } from '../SelectCheck';
import { useDocumentSelection } from '../dnd/DocumentSelectionContext';
import { DND_DOCUMENT, documentIdentityKey, type DocumentDragItem } from '../dnd/dndTypes';

interface DocumentTileProps {
  doc: DocumentListDocument;
  iconSize: IconSize;
  actions: DocumentActions;
  /** Fired when two unfoldered docs are dropped together → caller should open a "create folder" dialog. */
  onMergeIntoFolder: (source: DocumentListDocument[], target: DocumentListDocument) => void;
}

const NAME_SIZE_CLASSES: Record<IconSize, string> = {
  sm: 'text-[10px]',
  md: 'text-[11px]',
  lg: 'text-[12px]',
  xl: 'text-[13px]',
};

const BOTTOM_PADDING_CLASSES: Record<IconSize, string> = {
  sm: 'px-[7px] py-[4px]',
  md: 'px-[8px] py-[5px]',
  lg: 'px-[9px] py-[5px]',
  xl: 'px-[10px] py-[6px]',
};

const LINK_PADDING_CLASS = 'px-[2px] py-[2px]';

const GAP_CLASSES: Record<IconSize, string> = {
  sm: 'gap-1',
  md: 'gap-1.5',
  lg: 'gap-2',
  xl: 'gap-2',
};

const FILE_ICON_CLASSES: Record<IconSize, string> = {
  sm: 'w-3 h-3',
  md: 'w-3.5 h-3.5',
  lg: 'w-3.5 h-3.5',
  xl: 'w-4 h-4',
};

const MENU_BTN_CLASSES: Record<IconSize, string> = {
  sm: 'ml-0.5 h-[18px] w-[18px] rounded-sm',
  md: 'ml-0.5 h-[21px] w-[21px] rounded-sm',
  lg: 'ml-1 h-[23px] w-[23px] rounded',
  xl: 'ml-1.5 h-[25px] w-[25px] rounded',
};

const MENU_ICON_CLASSES: Record<IconSize, string> = {
  sm: 'w-[10px] h-[5px]',
  md: 'w-[12px] h-[6px]',
  lg: 'w-[13px] h-[6.5px]',
  xl: 'w-[14px] h-[7px]',
};

export function DocumentTile({
  doc,
  iconSize,
  actions,
  onMergeIntoFolder,
}: DocumentTileProps) {
  const href = `/${doc.type}/${encodeURIComponent(doc.id)}`;
  const selection = useDocumentSelection();

  const isSelected = selection.isSelected(doc);
  const isInFolder = Boolean(doc.folderId);
  const didDragRef = useRef(false);

  const [{ isDragging }, dragRef, previewRef] = useDrag<
    DocumentDragItem,
    void,
    { isDragging: boolean }
  >(() => {
    return {
      type: DND_DOCUMENT,
      item: () => {
        // If the dragged doc is selected and there are multiple selected, drag the group.
        const selected = selection.getSelectedDocs();
        const dragging = isSelected && selected.length > 1
          ? selected
          : [doc];
        // Reflect the actual drag in the selection so visuals match.
        if (!isSelected) selection.replace([doc]);
        return {
          items: dragging.map(({ id, type }) => ({ id, type })),
          docs: dragging,
          fromFolderId: doc.folderId,
        };
      },
      // A mouse drag ending on the same tile is followed by a click that would
      // open the doc. Flag the drag so handleClick can swallow that click; clear
      // on the next macrotask in case the drag ended elsewhere (no click fires).
      end: () => {
        didDragRef.current = true;
        setTimeout(() => { didDragRef.current = false; }, 0);
      },
      collect: (monitor: DragSourceMonitor) => ({ isDragging: monitor.isDragging() }),
    };
  }, [doc, isSelected, selection]);

  const [{ isOver, canDrop }, dropRef] = useDrop<
    DocumentDragItem,
    void,
    { isOver: boolean; canDrop: boolean }
  >(() => ({
    accept: DND_DOCUMENT,
    canDrop: (item) => {
      // Only allow drop-to-merge on unfoldered docs, and don't drop a doc on itself.
      if (isInFolder) return false;
      return !item.items.some((it) => documentIdentityKey(it) === documentIdentityKey(doc));
    },
    drop: (item) => onMergeIntoFolder(item.docs, doc),
    collect: (monitor) => ({
      isOver: monitor.isOver({ shallow: true }),
      canDrop: monitor.canDrop(),
    }),
  }), [doc, isInFolder, onMergeIntoFolder]);

  const isDropTarget = isOver && canDrop;

  const setRefs = (node: HTMLDivElement | null) => {
    dragRef(node);
    dropRef(node);
    previewRef(node);
  };

  const handleClick: React.MouseEventHandler = (e) => {
    if (didDragRef.current) {
      didDragRef.current = false;
      e.preventDefault();
      return;
    }
    // While anything is selected a plain click keeps selecting instead of opening.
    if (e.shiftKey || e.metaKey || e.ctrlKey || selection.selectionSize > 0) {
      e.preventDefault();
      selection.select(doc, { shift: e.shiftKey, meta: !e.shiftKey });
    }
  };

  return (
    <div
      ref={setRefs}
      data-doc-tile
      data-drop-target={isDropTarget ? 'true' : 'false'}
      aria-selected={isSelected}
      className={
        'group relative flex flex-col rounded-md glass-fill ' +
        'transition-[translate,box-shadow,opacity] duration-base ease-standard ' +
        'hover:-translate-y-0.5 hover:shadow-[inset_0_0_0_1px_var(--glass-line),inset_0_1px_0_var(--glass-glint),var(--glass-shadow)] ' +
        // iOS: suppress the long-press link preview/callout and selection magnifier so the
        // long-press is handed to the touch DnD backend instead of the native preview.
        'select-none [-webkit-touch-callout:none] ' +
        // An outline, since the glass fill's own shadow would hide a ring.
        (isSelected ? 'outline-2 outline-accent' : isDropTarget ? 'outline-2 outline-accent-line' : '') +
        (isDragging ? ' opacity-50' : '')
      }
    >
      <Link
        href={href}
        prefetch={false}
        draggable={false}
        className="relative block overflow-hidden rounded-t-md"
        aria-label={`Open ${doc.name}`}
        onClick={handleClick}
      >
        <div className="transition-transform duration-slow ease-standard group-hover:scale-[1.03] motion-reduce:group-hover:scale-100">
          <DocumentPreview doc={doc} />
        </div>
        <span className="glass-pane pointer-events-none absolute bottom-1.5 right-1.5 rounded-sm px-1.5 py-0.5 text-[10px] font-medium tabular-nums opacity-0 translate-y-1 transition duration-base ease-standard group-hover:opacity-100 group-hover:translate-y-0 group-has-focus-visible:opacity-100 group-has-focus-visible:translate-y-0">
          {formatDocumentSize(doc.size)}
        </span>
      </Link>
      <ReadingProgressBar doc={doc} />
      <SelectCheck
        checked={isSelected}
        selectionActive={selection.selectionSize > 0}
        label={`Select ${doc.name}`}
        onToggle={() => selection.toggle(doc)}
        overCover
        className="absolute left-2 top-2 z-10"
      />
      <div className={`flex items-center w-full ${BOTTOM_PADDING_CLASSES[iconSize]}`}>
        <Link
          href={href}
          prefetch={false}
          draggable={false}
          className={`flex items-center flex-1 min-w-0 rounded-md ${LINK_PADDING_CLASS} ${GAP_CLASSES[iconSize]}`}
          onClick={handleClick}
        >
          <span className="shrink-0 flex items-center">
            {doc.type === 'pdf' ? (
              <PDFIcon className={`${FILE_ICON_CLASSES[iconSize]} text-danger`} />
            ) : doc.type === 'epub' ? (
              <EPUBIcon className={`${FILE_ICON_CLASSES[iconSize]} text-accent`} />
            ) : (
              <FileIcon className={`${FILE_ICON_CLASSES[iconSize]} text-soft`} />
            )}
          </span>
          <span
            className={
              'leading-none font-medium truncate flex-1 min-w-0 ' +
              NAME_SIZE_CLASSES[iconSize] +
              ' ' +
              (isSelected ? 'text-accent' : 'text-foreground')
            }
          >
            {doc.name}
          </span>
        </Link>
        <DocumentActionsMenu
          doc={doc}
          actions={actions}
          size="xs"
          className={MENU_BTN_CLASSES[iconSize]}
          iconClassName={MENU_ICON_CLASSES[iconSize]}
        />
      </div>
    </div>
  );
}
