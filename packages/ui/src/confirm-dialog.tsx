import type { ReactNode } from 'react';
import { Button } from './button';
import { ModalFrame, ModalTitle } from './dialog';

interface ConfirmDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  isDangerous?: boolean;
  /** Options shown under the message, such as what else the action covers. */
  children?: ReactNode;
}

export function ConfirmDialog({
  isOpen,
  onClose,
  onConfirm,
  title,
  message,
  confirmText = 'Confirm',
  cancelText = 'Cancel',
  isDangerous = false,
  children,
}: ConfirmDialogProps) {
  return (
    <ModalFrame open={isOpen} onClose={onClose} panelTestId="confirm-dialog-panel">
      <ModalTitle>{title}</ModalTitle>
      <div className="mt-2">
        <p className="text-sm text-soft wrap-break-word">{message}</p>
      </div>
      {children ? <div className="mt-4">{children}</div> : null}

      <div className="mt-6 flex justify-end space-x-3">
        {/* An empty cancel label makes a one-button acknowledgement dialog. */}
        {cancelText && (
          <Button autoFocus variant="outline" size="sm" onClick={onClose}>
            {cancelText}
          </Button>
        )}
        <Button
          autoFocus={!cancelText}
          variant={isDangerous ? 'danger' : 'primary'}
          size="sm"
          className="text-wrap"
          onClick={onConfirm}
        >
          {confirmText}
        </Button>
      </div>
    </ModalFrame>
  );
}
