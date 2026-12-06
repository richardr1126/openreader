import {
  parseComputeLimitPolicyDocument,
  type ComputeLimitPolicyDocument,
} from '@openreader/runtime-config/compute-limits';
import { parseWorkerGenerationSettings, parseWorkerJobSettings, type WorkerGenerationSettings, type WorkerJobSettings } from '@openreader/runtime-config/compute-limit-broker';
import { getTtsCredentialBrokerConfig } from '../infrastructure/credential-broker-config';

export async function fetchComputeLimitPolicy(signal?: AbortSignal): Promise<{
  policy: ComputeLimitPolicyDocument;
  generation: WorkerGenerationSettings;
  jobs: WorkerJobSettings;
}> {
  const config = getTtsCredentialBrokerConfig();
  const url = new URL(config.url);
  url.pathname = '/api/internal/compute/limits/policy';
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const timeout = setTimeout(() => controller.abort(new Error('compute policy broker timeout')), config.timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    const body = await response.json().catch(() => null) as { policy?: unknown; generation?: unknown; jobs?: unknown } | null;
    const policy = parseComputeLimitPolicyDocument(body?.policy);
    const generation = body?.generation === undefined ? {} : parseWorkerGenerationSettings(body.generation);
    const jobs = body?.jobs === undefined ? {} : parseWorkerJobSettings(body.jobs);
    if (!response.ok || !policy || !generation || !jobs) throw new Error(`Compute policy broker request failed (${response.status})`);
    return { policy, generation, jobs };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}
