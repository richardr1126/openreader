'use client';

import { Popover } from '@base-ui/react/popover';
import { createContext, forwardRef, useCallback, useContext, useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { cn } from './cn';
import { IconButton } from './icon-button';
import { POPUP_PORTAL_ATTRIBUTE, placementProps, popupMotion, usePopupContainer, type PopupPlacement } from './portal';

type PopoverState = { open: boolean; close: () => void };

const PopoverCloseContext = createContext<(() => void) | null>(null);

/**
 * Owns the open state so content can close the popover after an action:
 * children may be a function of `{ open, close }`.
 */
export function PopoverRoot({
  open: controlledOpen,
  onOpenChange,
  children,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode | ((state: PopoverState) => ReactNode);
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback((next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  }, [controlledOpen, onOpenChange]);
  const close = useCallback(() => setOpen(false), [setOpen]);
  return (
    <PopoverCloseContext.Provider value={close}>
      <Popover.Root open={open} onOpenChange={setOpen}>
        {typeof children === 'function' ? children({ open, close }) : children}
      </Popover.Root>
    </PopoverCloseContext.Provider>
  );
}

const popoverTriggerClass =
  'inline-flex items-center rounded-md text-foreground outline-hidden transition-colors duration-fast ease-standard hover:bg-accent-wash hover:text-accent data-[popup-open]:bg-accent-wash data-[popup-open]:text-accent';

/** The popover's button. A kit button composed with `render` keeps its own look. */
export const PopoverTrigger = forwardRef<HTMLButtonElement, ComponentProps<typeof Popover.Trigger>>(
  function PopoverTrigger({ className, ...props }, ref) {
    return (
      <Popover.Trigger
        ref={ref}
        className={props.render || typeof className === 'function' ? className : cn(popoverTriggerClass, className)}
        {...props}
      />
    );
  },
);

export function PopoverIconTrigger(props: ComponentProps<typeof IconButton>) {
  return <Popover.Trigger render={<IconButton {...props} />} />;
}

export function PopoverSurface({
  flush = false,
  placement = 'bottom start',
  gap,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof Popover.Popup>, 'className'> & {
  /** Rows that run edge to edge, such as a menu, set their own padding. */
  flush?: boolean;
  placement?: PopupPlacement;
  gap?: number;
  className?: string;
}) {
  const container = usePopupContainer();
  return (
    <Popover.Portal container={container} {...{ [POPUP_PORTAL_ATTRIBUTE]: '' }}>
      {/* A trigger that a wider or narrower layout hides closes its popover, which stays shut when the trigger returns. */}
      <Popover.Positioner
        {...placementProps(placement, gap)}
        className="z-50 outline-hidden data-[anchor-hidden]:invisible"
        render={(positionerProps, state) => <PopoverPositioner anchorHidden={state.anchorHidden} {...positionerProps} />}
      >
        <Popover.Popup
          className={cn('glass-pane rounded-lg text-foreground outline-hidden', popupMotion, !flush && 'p-3', className)}
          {...props}
        >
          {children}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  );
}

function PopoverPositioner({ anchorHidden, ...props }: ComponentProps<'div'> & { anchorHidden: boolean }) {
  const close = useContext(PopoverCloseContext);
  useEffect(() => {
    if (anchorHidden) close?.();
  }, [anchorHidden, close]);
  return <div {...props} />;
}
