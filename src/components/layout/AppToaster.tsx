'use client';

import { Toaster, ToastBar } from 'react-hot-toast';
import { AboveModals, floatingPane } from '@openreader/ui';

const iconTheme = { primary: 'var(--accent)', secondary: 'var(--background)' };

/**
 * Toasts drawn as the kit's floating glass. The library's own bar stays a
 * transparent frame for its motion; its unlayered styles would otherwise win
 * over the kit's layered glass.
 */
export function AppToaster() {
  return (
    <AboveModals>
      <Toaster toastOptions={{ success: { iconTheme }, error: { iconTheme } }}>
        {(toast) => (
          <ToastBar
            toast={toast}
            style={{ ...toast.style, background: 'transparent', boxShadow: 'none', padding: 0, color: 'inherit' }}
          >
            {({ icon, message }) => (
              <div className={`${floatingPane} flex items-center gap-1 px-2.5 py-2 text-sm text-foreground`}>
                {icon}
                {message}
              </div>
            )}
          </ToastBar>
        )}
      </Toaster>
    </AboveModals>
  );
}
