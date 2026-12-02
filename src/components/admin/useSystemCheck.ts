'use client';

import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/client/query-keys';
import { useAuthSession } from '@/hooks/useAuthSession';
import {
  evaluateBrowserChecks,
  type SystemCheckItem,
  type SystemCheckReport,
  type WorkerProbeResult,
} from '@/lib/shared/system-check';

const PROBE_TIMEOUT_MS = 4_000;

// A no-cors request resolves (opaque) when the worker answers and rejects when the
// browser cannot connect, which is exactly what playback audio depends on.
async function probeWorkerFromBrowser(workerPublicUrl: string): Promise<WorkerProbeResult> {
  try {
    await fetch(new URL('/health/ready', workerPublicUrl), {
      mode: 'no-cors',
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return 'reachable';
  } catch {
    return 'unreachable';
  }
}

async function loadChecks(): Promise<SystemCheckItem[]> {
  const res = await fetch('/api/admin/system-check', { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const report = (await res.json()) as SystemCheckReport;
  const workerProbe = report.workerPublicUrl ? await probeWorkerFromBrowser(report.workerPublicUrl) : null;
  return [
    ...report.checks,
    ...evaluateBrowserChecks({
      pageOrigin: window.location.origin,
      baseUrl: report.baseUrl,
      trustedOrigins: report.trustedOrigins,
      workerPublicUrl: report.workerPublicUrl,
      workerProbe,
    }),
  ];
}

/** The admin system check: the server's results plus what only this browser can judge. */
export function useSystemCheck({ enabled }: { enabled: boolean }) {
  const { data: session } = useAuthSession();
  const userId = session?.user?.id;
  return useQuery({
    queryKey: queryKeys.admin(userId ?? 'no-session', 'system-check'),
    queryFn: loadChecks,
    enabled: enabled && Boolean(userId),
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}
