'use client';

import { useEffect, useEffectEvent, useId, useRef, type ReactNode } from 'react';
import { XCircleIcon } from '@openreader/ui/icons';
import { useReaderSidebarBounds } from '@/hooks/useReaderSidebarBounds';
import { IconButton, Tooltip, cn, usePresence } from '@openreader/ui';

interface ReaderSidebarShellProps {
  isOpen: boolean;
  onClose: () => void;
  ariaLabel: string;
  title: string;
  subtitle?: string;
  children: ReactNode;
  headerActions?: ReactNode;
  footer?: ReactNode;
  bodyClassName?: string;
  panelClassName?: string;
  /** Where focus lands once the panel opens; the panel itself when it gives nothing. */
  initialFocus?: () => HTMLElement | null;
}

export function ReaderSidebarShell({
  isOpen,
  onClose,
  ariaLabel,
  title,
  subtitle,
  children,
  headerActions,
  footer,
  bodyClassName = 'flex-1 overflow-y-auto px-4 py-4',
  panelClassName = '',
  initialFocus,
}: ReaderSidebarShellProps) {
  const takeInitialFocus = useEffectEvent(() => initialFocus?.() ?? panelRef.current);
  const bounds = useReaderSidebarBounds(isOpen);
  const panelRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const { mounted, closing, settled: interactive, presenceProps } = usePresence(isOpen);
  const panelId = useId();

  useEffect(() => {
    if (!isOpen) return;
    const opener = document.activeElement as HTMLElement | null;
    openerRef.current = opener;
    return () => {
      // Return focus from a closing panel, but not from a control the user chose.
      const active = document.activeElement;
      if (active === document.body || active?.closest(`[data-reader-sidebar-panel="${panelId}"]`)) {
        if (opener?.isConnected) opener.focus();
      }
    };
  }, [isOpen, panelId]);

  const close = useEffectEvent(() => onClose());
  useEffect(() => {
    if (!isOpen) return;
    // A panel a key opened takes focus only once it settles; Escape before then reaches the page.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const active = document.activeElement;
      if (active !== document.body && active !== openerRef.current) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !interactive) return;
    // Focus only once the panel has reached its final position and is not inert.
    const frame = requestAnimationFrame(() => {
      // Whatever opened it (a key, the menu that has since closed), focus moves
      // in, unless the user already chose something inside while it entered.
      if (panelRef.current?.contains(document.activeElement)) return;
      takeInitialFocus()?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen, interactive]);

  return (
    mounted ? (
      <div
        className="fixed inset-x-0 z-50 pointer-events-none"
        style={{ top: bounds.top, bottom: bounds.bottom }}
      >
        <button
            type="button"
            tabIndex={-1}
            aria-label="Close"
            onClick={onClose}
            className={cn('sm:hidden absolute inset-0 overlay-dim backdrop-blur-xs pointer-events-auto transition-opacity duration-base ease-standard starting:opacity-0', closing && 'opacity-0 duration-fast')}
          />

          <aside
            {...presenceProps}
            ref={panelRef}
            tabIndex={-1}
            data-reader-sidebar-panel={panelId}
            role="dialog"
            aria-label={ariaLabel}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || event.defaultPrevented) return;
              event.preventDefault();
              event.stopPropagation();
              onClose();
            }}
            className={`reader-sidebar-panel glass-pane glass-dense absolute inset-y-0 right-0 sm:right-3 sm:top-3 sm:bottom-3 pointer-events-auto sm:rounded-lg flex flex-col transition-[translate,opacity] duration-slow ease-standard starting:translate-x-full data-[closing]:translate-x-full data-[closing]:duration-base sm:starting:translate-x-8 sm:starting:opacity-0 sm:data-[closing]:translate-x-8 sm:data-[closing]:opacity-0 ${panelClassName}`}
          >
            {/* A delayed animation can look stationary before it starts. Keep the
                controls inert until it settles so a press cannot lose its release
                as the panel slides; the panel itself still takes the press, so it
                cannot fall through to the backdrop or the reader. */}
            <div inert={!isOpen || !interactive} className="contents">
              <div className="border-b border-line-soft px-4 py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-foreground">{title}</h2>
                  {subtitle ? <p className="mt-0.5 text-xs text-soft">{subtitle}</p> : null}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {headerActions}
                  <Tooltip label="Close" shortcut="Esc">
                    <IconButton
                      onClick={onClose}
                      aria-label="Close"
                      tone="surface"
                      className="text-soft"
                    >
                      <XCircleIcon className="w-4 h-4" />
                    </IconButton>
                  </Tooltip>
                </div>
              </div>

              <div className={bodyClassName}>
                {children}
              </div>

              {footer}
            </div>
          </aside>
      </div>
    ) : null
  );
}
