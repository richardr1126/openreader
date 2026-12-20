'use client';

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEventHandler,
  type ReactNode,
} from 'react';
import { POPUP_PORTAL_ATTRIBUTE, PopupContainerContext } from './portal';
import { raiseAboveModals } from './top-layer';
import { variants } from './variants';
import { cn } from './cn';
import { floatingPane } from './surface';

export type DialogSize = 'sm' | 'md' | 'lg' | 'xl';

export const dialogPanelStyles = variants({
  base: `${floatingPane} w-full text-left align-middle animate-glass-in`,
  variants: {
    size: {
      sm: 'max-w-md p-5',
      md: 'max-w-md p-6',
      lg: 'max-w-2xl p-6',
      xl: 'max-w-4xl overflow-hidden',
    },
  },
  defaults: {
    size: 'md',
  },
});

const FOCUSABLE = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const TitleIdContext = createContext<string | undefined>(undefined);

/**
 * Recently focused elements, newest last. A closing modal returns focus to the
 * newest one still on the page, so a modal opened from a menu item returns
 * focus to the menu's button.
 */
const focusHistory: Element[] = [];
if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (event) => {
    if (!(event.target instanceof Element)) return;
    // Focus inside a popup menu or listbox belongs to the control that opened
    // it, which labels the popup and is where focus goes when the popup closes.
    const popup = event.target.closest('[role="menu"][aria-labelledby], [role="listbox"][aria-labelledby]');
    const opener = popup && document.getElementById(popup.getAttribute('aria-labelledby')!.split(' ')[0]);
    const entry = opener ?? event.target;
    const index = focusHistory.indexOf(entry);
    if (index !== -1) focusHistory.splice(index, 1);
    focusHistory.push(entry);
    if (focusHistory.length > 8) focusHistory.shift();
  }, true);
}

/** Dialogs this module closed, whose queued `close` event is not the browser's. */
const closedHere = new WeakSet<HTMLDialogElement>();

function closeModal(dialog: HTMLDialogElement, returnTo: readonly Element[]) {
  closedHere.add(dialog);
  dialog.close();
  // The browser returns focus to whatever was focused at opening, which may be
  // a menu item on its way out; return it to the control that remains instead.
  const target = [...returnTo].reverse().find((element) => element.isConnected && !dialog.contains(element));
  if (target instanceof HTMLElement || target instanceof SVGElement) target.focus({ preventScroll: true });
}

/**
 * A modal on the native `<dialog>` element. The browser owns the top layer
 * and page inertness; closing returns focus through `focusHistory`. Nothing closes it behind the
 * caller's back: it asks `onClose` on Escape or on a press that starts and ends
 * on the backdrop, and otherwise follows `open`.
 */
function NativeModal({
  open,
  onClose,
  onKeyDown,
  labelledBy,
  label,
  overlayClassName,
  children,
}: {
  open: boolean;
  onClose: () => void;
  onKeyDown?: KeyboardEventHandler<HTMLElement>;
  labelledBy?: string;
  /** A name for a dialog with no title to point at. */
  label?: string;
  overlayClassName: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const openRef = useRef(open);
  const onCloseRef = useRef(onClose);
  const pressOnBackdropRef = useRef(false);
  const returnFocusRef = useRef<Element[]>([]);
  // Content mounts only once the dialog is showing, so `autoFocus` lands.
  const [shown, setShown] = useState(false);

  useLayoutEffect(() => {
    openRef.current = open;
    onCloseRef.current = onClose;
  });

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        returnFocusRef.current = [...focusHistory];
        dialog.showModal();
        raiseAboveModals();
      }
      // Content mounts only after showModal(), so autoFocus lands inside it.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setShown(true);
    } else {
      if (dialog.open) closeModal(dialog, returnFocusRef.current);
      setShown(false);
    }
  }, [open]);

  // A modal removed while open closes first, so focus still returns.
  useLayoutEffect(() => {
    const dialog = ref.current;
    const returnFocus = returnFocusRef;
    return () => {
      if (dialog?.open) closeModal(dialog, returnFocus.current);
    };
  }, []);

  useEffect(() => {
    const dialog = ref.current;
    if (!shown || !dialog) return;
    const active = document.activeElement;
    if (active === dialog || !dialog.contains(active)) {
      dialog.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    }
  }, [shown]);

  const isBackdrop = (target: EventTarget | null) => {
    const dialog = ref.current;
    if (!dialog || !(target instanceof Element)) return false;
    if (target !== dialog && !(target.hasAttribute('data-modal-backdrop') && target.closest('dialog') === dialog)) {
      return false;
    }
    // A press outside an open listbox or menu only closes that popup.
    return !dialog.querySelector(`:scope > [${POPUP_PORTAL_ATTRIBUTE}]`);
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : label}
      // The dialog scrolls, so it sits inside the safe area rather than padding to it.
      className="fixed inset-x-safe bottom-0 top-[env(safe-area-inset-top,0px)] m-0 h-auto max-h-none w-auto max-w-none overflow-y-auto border-0 bg-transparent p-0 text-foreground backdrop:bg-transparent"
      onCancel={(event) => {
        event.preventDefault();
        onCloseRef.current();
      }}
      onClose={(event) => {
        // A close this module made fires late, perhaps after a reopening.
        if (closedHere.delete(event.currentTarget)) return;
        // The browser may close a modal itself, as on a repeated Escape. Ask the
        // caller, and reopen if it keeps the modal open.
        if (!openRef.current) return;
        onCloseRef.current();
        requestAnimationFrame(() => {
          const dialog = ref.current;
          if (openRef.current && dialog?.isConnected && !dialog.open) dialog.showModal();
        });
      }}
      onPointerDown={(event) => {
        pressOnBackdropRef.current = isBackdrop(event.target);
      }}
      onClick={(event) => {
        const fromBackdrop = pressOnBackdropRef.current;
        pressOnBackdropRef.current = false;
        if (fromBackdrop && isBackdrop(event.target)) onCloseRef.current();
      }}
      onKeyDown={onKeyDown}
    >
      {/* Dimmed but not blurred, so the page shows through the modal's own frosted glass. */}
      <div data-modal-backdrop className={cn('fixed inset-0 overlay-dim', shown && 'animate-fade-in')} />
      {shown ? (
        // Menus, popovers and selects opened inside the modal mount into it.
        <PopupContainerContext.Provider value={ref}>
          <div data-modal-backdrop className={overlayClassName}>
            {children}
          </div>
        </PopupContainerContext.Provider>
      ) : null}
    </dialog>
  );
}

export function ModalFrame({
  open,
  onClose,
  children,
  size = 'md',
  panelClassName,
  panelTestId,
  onKeyDown,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  size?: DialogSize;
  panelClassName?: string;
  panelTestId?: string;
  onKeyDown?: KeyboardEventHandler<HTMLElement>;
}) {
  const titleId = useId();
  return (
    <NativeModal
      open={open}
      onClose={onClose}
      onKeyDown={onKeyDown}
      labelledBy={titleId}
      overlayClassName="relative flex min-h-full items-start justify-center p-4 pt-6 text-center sm:items-center sm:pt-4"
    >
      <TitleIdContext.Provider value={titleId}>
        <div data-testid={panelTestId} className={dialogPanelStyles({ size, className: panelClassName })}>
          {children}
        </div>
      </TitleIdContext.Provider>
    </NativeModal>
  );
}

export function ModalTitle({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <h3 id={useContext(TitleIdContext)} className={cn('text-lg font-semibold leading-6 text-foreground', className)}>
      {children}
    </h3>
  );
}

export function DrawerFrame({
  open,
  onClose,
  children,
  side = 'left',
  label,
  className,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  side?: 'left' | 'right';
  /** The drawer's accessible name. */
  label: string;
  className?: string;
}) {
  return (
    <NativeModal
      open={open}
      onClose={onClose}
      label={label}
      overlayClassName={cn(
        'fixed inset-y-0 flex',
        // Ends short of the far edge's safe area, which a narrow screen may reach.
        side === 'left' ? 'left-0 max-w-[calc(100%-env(safe-area-inset-right,0px))]' : 'right-0 max-w-[calc(100%-env(safe-area-inset-left,0px))]',
      )}
    >
      <div
        className={cn(
          'glass-pane h-full min-w-0 max-w-full rounded-none pt-[env(safe-area-inset-top,0px)]',
          side === 'left'
            ? 'animate-slide-in-left pl-[env(safe-area-inset-left,0px)]'
            : 'animate-slide-in-right pr-[env(safe-area-inset-right,0px)]',
          className,
        )}
      >
        {children}
      </div>
    </NativeModal>
  );
}
