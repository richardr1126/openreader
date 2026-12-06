import type { Metadata } from 'next';
import { AuthCard } from '@/components/auth/AuthCard';

// The extension consumes result parameters from the tab URL; this page has no request state.
export const dynamic = 'force-static';

export const metadata: Metadata = {
  title: 'Return to the OpenReader extension',
  referrer: 'no-referrer',
  robots: { index: false, follow: false, noarchive: true },
};

export default function BrowserExtensionReturnPage() {
  return (
    <main className="flex h-dvh flex-col overflow-hidden bg-background">
      <AuthCard
        title="Return to the OpenReader extension"
        description={<p>Open OpenReader from your browser toolbar to check your connection. You can close this tab.</p>}
      />
    </main>
  );
}
