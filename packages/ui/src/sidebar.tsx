import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from './cn';

export function Sidebar({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLElement> & { children: ReactNode }) {
  return (
    <aside
      className={cn('glass-pane rounded-lg text-foreground', className)}
      {...props}
    >
      {children}
    </aside>
  );
}
