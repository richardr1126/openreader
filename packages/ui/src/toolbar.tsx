import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import { cn } from './cn';
import { variants } from './variants';
import { motionPress } from './tokens';

export const toolbarButtonStyles = variants({
  base: cn('inline-flex h-7 items-center rounded-md px-2 text-xs disabled:pointer-events-none disabled:opacity-50', motionPress),
  variants: {
    active: {
      true: 'accent-fill text-accent',
      false: 'glass-fill text-foreground hover:accent-fill hover:text-accent',
    },
  },
  defaults: {
    active: 'false',
  },
});

/** A top bar's row of controls. The app places it and draws the bar around it. */
export function Toolbar({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & { children: ReactNode }) {
  return (
    <div className={cn('w-full', className)} {...props}>
      <div className="px-2 sm:px-3 py-1 min-h-10 flex items-center gap-1.5 sm:gap-2">{children}</div>
    </div>
  );
}

export function ToolbarButton({
  active = false,
  className,
  children,
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <button type={type} className={toolbarButtonStyles({ active: active ? 'true' : 'false', className })} {...props}>
      {children}
    </button>
  );
}

export function ToolbarGroup({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & { children: ReactNode }) {
  return (
    <div className={cn('inline-flex shrink-0 items-center gap-0.5 rounded-md glass-fill p-0.5', className)} {...props}>
      {children}
    </div>
  );
}

export function ToolbarSegment({
  active = false,
  className,
  children,
  type = 'button',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex h-6 items-center justify-center rounded-sm text-xs transition-[color,background-color,box-shadow] duration-fast ease-standard',
        // The chosen segment is "on" like a toolbar button: the accent wash under one accent rim.
        active ? 'accent-fill text-accent' : 'text-soft hover:accent-fill hover:text-accent',
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}
