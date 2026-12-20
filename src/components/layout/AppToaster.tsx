'use client';

import { Toaster, ToastBar } from 'react-hot-toast';
import { AboveModals, floatingPane } from '@openreader/ui';

/** The library's own 16px margin, within the device's safe area. */
const containerStyle = {
  top: 'calc(env(safe-area-inset-top, 0px) + 16px)',
  right: 'calc(env(safe-area-inset-right, 0px) + 16px)',
  left: 'calc(env(safe-area-inset-left, 0px) + 16px)',
};
const iconTheme = { primary: 'var(--accent)', secondary: 'var(--background)' };

/**
 * Toasts drawn as the kit's floating glass. The library's own bar stays a
 * transparent frame for its motion; its unlayered styles would otherwise win
 * over the kit's layered glass.
 */
export function AppToaster() {
  return (
    <AboveModals>
      <Toaster containerStyle={containerStyle} toastOptions={{ success: { iconTheme }, error: { iconTheme } }}>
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
