'use client';

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { ComputeLocation, InstallProfile } from '@/lib/shared/install-profile';

/**
 * Site-wide runtime config resolved at SSR time and injected via
 * `window.__RUNTIME_CONFIG__`. Replaces module-scope reads of
 * build-time public env flags so admin edits take effect on the next page
 * load without a redeploy. Read-only from the client; admin writes go
 * through `/api/admin/settings` and trigger a reload.
 *
 * Keep this in sync with `RUNTIME_CONFIG_SCHEMA` on the server.
 */
export interface RuntimeConfig {
  defaultTtsProvider: string;
  changelogFeedUrl: string;
  appVersion: string;
  signupPolicy: 'open' | 'approval' | 'closed';
  allowAnonymousSessions: boolean;
  enableTtsProvidersTab: boolean;
  enableAudiobookExport: boolean;
  enableDocxConversion: boolean;
  showAllProviderModels: boolean;
  showNarrationStoragePicker: boolean;
  ttsCacheMaxSizeBytes: number;
  ttsCacheTtlMs: number;
  ttsUpstreamMaxRetries: number;
  ttsUpstreamTimeoutMs: number;
  computeAvailable: boolean;
  accountEmailsEnabled: boolean;
  gutenbergCatalogEnabled: boolean;
  /** Derived deployment fact (not an admin setting); presentation only. */
  installProfile: InstallProfile;
  /** Where compute runs, for wording ("in the cloud", "on this device"). */
  computeLocation: ComputeLocation;
}

const RUNTIME_DEFAULTS: RuntimeConfig = {
  defaultTtsProvider: 'custom-openai',
  changelogFeedUrl: 'https://docs.openreader.richardr.dev/changelog/manifest.json',
  appVersion: '0.0.0',
  signupPolicy: 'open',
  allowAnonymousSessions: false,
  enableTtsProvidersTab: true,
  enableAudiobookExport: true,
  enableDocxConversion: true,
  showAllProviderModels: true,
  showNarrationStoragePicker: true,
  ttsCacheMaxSizeBytes: 256 * 1024 * 1024,
  ttsCacheTtlMs: 1000 * 60 * 30,
  ttsUpstreamMaxRetries: 2,
  ttsUpstreamTimeoutMs: 285_000,
  computeAvailable: true,
  accountEmailsEnabled: false,
  gutenbergCatalogEnabled: false,
  installProfile: 'server',
  computeLocation: 'server',
};

declare global {
  // Injected via SSR in `src/app/layout.tsx`. Always defined in the browser.
  interface Window {
    __RUNTIME_CONFIG__?: Partial<RuntimeConfig>;
  }
}

function readInjectedConfig(): RuntimeConfig {
  if (typeof window === 'undefined') return { ...RUNTIME_DEFAULTS };
  const injected = window.__RUNTIME_CONFIG__;
  if (!injected || typeof injected !== 'object') return { ...RUNTIME_DEFAULTS };
  return { ...RUNTIME_DEFAULTS, ...injected };
}

const RuntimeConfigContext = createContext<RuntimeConfig>({ ...RUNTIME_DEFAULTS });

export function RuntimeConfigProvider({
  children,
  value,
}: {
  children: ReactNode;
  /** Optional override (for tests). When omitted, reads from window. */
  value?: RuntimeConfig;
}) {
  const resolved = useMemo<RuntimeConfig>(() => value ?? readInjectedConfig(), [value]);
  return <RuntimeConfigContext.Provider value={resolved}>{children}</RuntimeConfigContext.Provider>;
}

export function useRuntimeConfig(): RuntimeConfig {
  return useContext(RuntimeConfigContext);
}

export function useFeatureFlag<K extends keyof RuntimeConfig>(key: K): RuntimeConfig[K] {
  const cfg = useRuntimeConfig();
  return cfg[key];
}
