'use client';

import Link from 'next/link';
import { useRef } from 'react';
import { useDrag, useDrop, type DragSourceMonitor } from 'react-dnd';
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
        'group relative overflow-hidden rounded-sm bg-surface ' +
        'shadow-[0_0_0_1px_var(--glass-line)] transition-[translate,box-shadow,opacity] duration-base ease-standard ' +
        'hover:-translate-y-0.5 hover:shadow-[0_0_0_1px_var(--glass-line),var(--glass-shadow)] ' +
        // iOS: suppress the long-press link preview/callout and selection magnifier so the
        // long-press is handed to the touch DnD backend instead of the native preview.
        'select-none [-webkit-touch-callout:none] ' +
        // An outline, since the card's own shadow would hide a ring.
        (isSelected ? 'outline-2 outline-accent' : isDropTarget ? 'outline-2 outline-accent-line' : '') +
        (isDragging ? ' opacity-50' : '')
      }
    >
      <Link
        href={href}
        prefetch={false}
        draggable={false}
        className="block"
        aria-label={`Open ${doc.name}`}
        onClick={handleClick}
      >
        <div className="transition-transform duration-slow ease-standard group-hover:scale-[1.03] motion-reduce:group-hover:scale-100">
          <DocumentPreview doc={doc} />
        </div>
      </Link>
      <SelectCheck
        checked={isSelected}
        selectionActive={selection.selectionSize > 0}
        label={`Select ${doc.name}`}
        onToggle={() => selection.toggle(doc)}
        overCover
        className="absolute left-2 top-2 z-10"
      />
      <span className="glass-pane pointer-events-none absolute right-2 top-2 z-10 rounded-sm px-1.5 py-0.5 text-[10px] font-medium tabular-nums opacity-0 -translate-y-1 transition duration-base ease-standard group-hover:opacity-100 group-hover:translate-y-0 group-has-focus-visible:opacity-100 group-has-focus-visible:translate-y-0">
        {formatDocumentSize(doc.size)}
      </span>
      {/* The name and actions float over the cover as glass. */}
      <div className={`glass-pane absolute! inset-x-1.5 bottom-1.5 z-10 flex items-center overflow-hidden rounded-sm ${BOTTOM_PADDING_CLASSES[iconSize]}`}>
        <Link
          href={href}
          prefetch={false}
          draggable={false}
          className={`flex items-center flex-1 min-w-0 rounded-sm ${LINK_PADDING_CLASS}`}
          onClick={handleClick}
        >
          <span
            className={
              'leading-tight font-medium truncate flex-1 min-w-0 ' +
              // One line, cut off like the gallery. With a mouse the actions button floats over the end, so the name has the
              // bar's full width and only fades out under the button while it shows.
              'transition-[mask-position] duration-base [mask-image:linear-gradient(to_left,transparent_1.5rem,#000_2.75rem)] [mask-size:calc(100%+2.75rem)_100%] [mask-position:right_-2.75rem_top_0] [mask-repeat:no-repeat] ' +
              'group-hover:[mask-position:right_0_top_0] group-has-focus-visible:[mask-position:right_0_top_0] group-has-data-[popup-open]:[mask-position:right_0_top_0] [@media(hover:none)]:[mask-image:none] ' +
              NAME_SIZE_CLASSES[iconSize] +
              ' ' +
              (isSelected ? 'font-semibold text-foreground' : 'text-foreground')
            }
          >
            {doc.name}
          </span>
        </Link>
        <DocumentActionsMenu
          doc={doc}
          actions={actions}
          size="xs"
          // Shown on hover or focus with a mouse, so a full grid stays calm; always on touch.
          className={`${MENU_BTN_CLASSES[iconSize]} opacity-0 transition-opacity duration-base group-hover:opacity-100 group-has-focus-visible:opacity-100 data-[popup-open]:opacity-100 [@media(hover:hover)]:absolute [@media(hover:hover)]:right-1 [@media(hover:hover)]:top-1/2 [@media(hover:hover)]:-translate-y-1/2 [@media(hover:none)]:opacity-100`}
          iconClassName={MENU_ICON_CLASSES[iconSize]}
        />
        <div className="absolute inset-x-0 bottom-0">
          <ReadingProgressBar doc={doc} />
        </div>
      </div>
    </div>
  );
}
