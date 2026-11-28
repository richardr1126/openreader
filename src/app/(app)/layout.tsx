import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { Toaster } from 'react-hot-toast';
import { AboveModals } from '@/components/ui/top-layer';

import { Providers } from '@/app/providers';
import { ConfigProvider } from '@/contexts/ConfigContext';
import { ReaderAppsProvider } from '@/contexts/ReaderAppsContext';
import { AppMain, AppShell } from '@/components/layout';
import { getAuthContext } from '@/lib/server/auth/auth';
import { getAuthBaseUrl, getOidcPublicAuthConfig, isGithubAuthEnabled } from '@/lib/server/auth/config';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  robots: {
    index: false,
    follow: false,
    googleBot: {
      index: false,
      follow: false,
      noimageindex: true,
      'max-snippet': 0,
      'max-video-preview': 0,
    },
  },
};

export default async function AppLayout({ children }: { children: ReactNode }) {
  const authBaseUrl = getAuthBaseUrl();
  const githubAuthEnabled = isGithubAuthEnabled();
  const oidcAuth = getOidcPublicAuthConfig();
  const { session, user } = await getAuthContext({ headers: await headers() });
  const initialSession = session && user && {
    user,
    session: {
      id: session.session.id,
      userId: session.session.userId,
      expiresAt: session.session.expiresAt,
    },
  };

  return (
    <Providers
      authBaseUrl={authBaseUrl}
      githubAuthEnabled={githubAuthEnabled}
      oidcAuth={oidcAuth}
      initialSession={initialSession}
    >
      {/* Keep the preferences query/context mounted across library and reader navigation. */}
      <ConfigProvider>
        <ReaderAppsProvider>
          <AppShell>
            <AppMain>{children}</AppMain>
          </AppShell>
        </ReaderAppsProvider>
      </ConfigProvider>
      <AboveModals>
        <Toaster
          toastOptions={{
            style: {
              background: 'var(--offbase)',
              color: 'var(--foreground)',
            },
            success: {
              iconTheme: {
                primary: 'var(--accent)',
                secondary: 'var(--background)',
              },
            },
            error: {
              iconTheme: {
                primary: 'var(--accent)',
                secondary: 'var(--background)',
              },
            },
          }}
        />
      </AboveModals>
    </Providers>
  );
}
