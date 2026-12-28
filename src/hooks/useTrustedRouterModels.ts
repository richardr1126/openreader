'use client';
import { useQuery } from '@tanstack/react-query';
import type { TrustedRouterSpeechModel } from '@openreader/tts/trustedrouter';
import { queryKeys } from '@/lib/client/query-keys';

export function useTrustedRouterModels(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.trustedRouterModels(), enabled, staleTime: 5 * 60_000,
    queryFn: async ({ signal }): Promise<TrustedRouterSpeechModel[]> => {
      const response = await fetch('/api/tts/models?provider=trustedrouter', { signal });
      if (!response.ok) throw new Error('Could not load TrustedRouter speech models');
      return ((await response.json()) as { models: TrustedRouterSpeechModel[] }).models;
    },
  });
}
