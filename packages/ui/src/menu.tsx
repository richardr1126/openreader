'use client';

import { Menu } from '@base-ui/react/menu';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from './cn';
import { POPUP_PORTAL_ATTRIBUTE, placementProps, popupMotion, usePopupContainer, type PopupPlacement } from './portal';

export const MenuRoot = Menu.Root;

/** The menu's button. Compose a kit button with `render`, e.g. `render={<IconButton />}`. */
export const MenuTrigger = Menu.Trigger;

export function MenuItemsSurface({
  placement = 'bottom end',
  gap,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof Menu.Popup>, 'className'> & {
  placement?: PopupPlacement;
  gap?: number;
  className?: string;
}) {
  const container = usePopupContainer();
  return (
    <Menu.Portal container={container} {...{ [POPUP_PORTAL_ATTRIBUTE]: '' }}>
      <Menu.Positioner {...placementProps(placement, gap)} className="z-50 outline-hidden">
        <Menu.Popup className={cn('glass-pane rounded-md p-1 outline-hidden', popupMotion, className)} {...props}>
          {children}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  );
}

const menuItemBase =
  'flex w-full cursor-default select-none items-center gap-2 rounded-sm px-2 py-2 text-xs outline-hidden transition-colors duration-fast ease-standard data-[disabled]:cursor-not-allowed data-[disabled]:text-faint';

export function MenuActionItem({
  tone = 'default',
  activeOverride = false,
  disabled = false,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof Menu.Item>, 'className' | 'children'> & {
  tone?: 'default' | 'danger';
  activeOverride?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Menu.Item
      disabled={disabled}
      className={cn(
        menuItemBase,
        tone === 'danger'
          ? 'text-danger data-[highlighted]:bg-danger-wash'
          : cn('text-foreground data-[highlighted]:bg-accent-wash data-[highlighted]:text-accent', activeOverride && 'bg-accent-wash text-accent'),
        className,
      )}
      {...props}
    >
      {children}
    </Menu.Item>
  );
}
