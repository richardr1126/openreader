import type { ReactNode } from 'react';
import { cn } from '@openreader/ui';

export function AppShell({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('app-shell h-(--app-height) flex flex-col bg-background overflow-hidden', className)}>
      <a href="#main-content" className="skip-link">Skip to main content</a>
      {children}
    </div>
  );
}

export function AppMain({ children, className }: { children: ReactNode; className?: string }) {
  return <main className={cn('flex-1 min-h-0 flex flex-col', className)}>{children}</main>;
}
