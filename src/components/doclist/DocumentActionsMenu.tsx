'use client';

import { DotsHorizontalIcon } from '@openreader/ui/icons';
import type { DocumentListDocument } from '@/types/documents';
import {
  IconButton,
  MenuActionItem,
  MenuItemsSurface,
  MenuRoot,
 
  MenuTrigger,
} from '@openreader/ui';
import { useDocumentSelection } from './dnd/DocumentSelectionContext';
import type { DocumentActions } from './document-actions';
import { MoveToFolderItems } from './MoveToFolderItems';
import { TrashIcon } from './window/finderIcons';

/**
 * Three-dots menu for one document. When the document is part of a multi-item
 * selection the file actions apply to the whole selection, like Finder.
 */
export function DocumentActionsMenu({
  doc,
  actions,
  size = 'sm',
  className,
  iconClassName = 'h-2 w-4',
}: {
  doc: DocumentListDocument;
  actions: DocumentActions;
  size?: 'xs' | 'sm';
  className?: string;
  iconClassName?: string;
}) {
  const selection = useDocumentSelection();
  const selected = selection.isSelected(doc);
  const targets = selected && selection.selectionSize > 1 ? selection.getSelectedDocs() : [doc];
  const multi = targets.length > 1;

  return (
    <MenuRoot>
      <MenuTrigger
        render={<IconButton size={size} className={className} />}
        aria-label={`Actions for ${doc.name}`}
        title="Actions"
        onClick={(event: React.MouseEvent) => event.stopPropagation()}
      >
        <DotsHorizontalIcon className={iconClassName} />
      </MenuTrigger>
        <MenuItemsSurface placement="bottom end" className="min-w-[200px] max-w-[260px]">
          <MoveToFolderItems
            docs={targets}
            folders={actions.folders}
            onMove={actions.onMove}
            onNewFolder={actions.onNewFolder}
          />
          <div className="my-1 border-t border-line-soft" role="separator" />
          <MenuActionItem tone="danger" onClick={() => actions.onDelete(targets)}>
            <TrashIcon className="h-4 w-4 shrink-0" />
            {multi ? `Delete ${targets.length} items` : 'Delete'}
          </MenuActionItem>
        </MenuItemsSurface>
    </MenuRoot>
  );
}
