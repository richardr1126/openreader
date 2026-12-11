'use client';

import { useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { extensionBrowsers, supportedExtensionBrowser } from '@/lib/shared/browser-extension';
import { useRuntimeConfig } from '@/contexts/RuntimeConfigContext';
import { queryKeys } from '@/lib/client/query-keys';

const subscribe = () => () => {};
const clientBrowser = () => supportedExtensionBrowser(navigator.userAgent, navigator.maxTouchPoints);
const serverBrowser = () => undefined;

export function useBrowserExtensionBeta() {
  const browser = useSyncExternalStore(subscribe, clientBrowser, serverBrowser);
  const { installProfile } = useRuntimeConfig();
  const eligible = installProfile !== 'desktop' && !!browser;
  const downloads = useQuery({
    queryKey: queryKeys.browserExtensionDownloads(),
    queryFn: async ({ signal }) => {
      const response = await fetch('/extension/releases.json', { signal });
      if (!response.ok) return [];
      const { browsers } = await response.json() as { browsers?: unknown };
      return Array.isArray(browsers) ? extensionBrowsers.filter(browser => browsers.includes(browser)) : [];
    },
    enabled: eligible,
    staleTime: 5 * 60_000,
    retry: false,
  });
  return {
    available: eligible && !!browser && !!downloads.data?.includes(browser),
    pending: installProfile !== 'desktop' && (browser === undefined || (eligible && downloads.isPending)),
  };
}
