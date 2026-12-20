import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from './cn';

export function Sidebar({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLElement> & { children: ReactNode }) {
  return (
    <aside
      className={cn(
        'rounded-lg border border-line-soft bg-surface text-foreground',
        'docked:rounded-none docked:border-y-0 docked:border-l-0',
        className,
      )}
      {...props}
    >
      {children}
    </aside>
  );
}
