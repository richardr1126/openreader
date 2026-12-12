import { NextRequest, NextResponse } from 'next/server';
import { parseWorkerSettingsSnapshot } from '@openreader/runtime-config/compute-limit-broker';
import { requireAdminContext } from '@/lib/server/auth/admin';
import { ComputeWorkerClient } from '@/lib/server/compute-worker/client';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest): Promise<Response> {
  const ctx = await requireAdminContext(req);
  if (ctx instanceof Response) return ctx;

  // An older, stopped, or unreachable worker cannot supply live values.
  const report = await Promise.resolve().then(() => new ComputeWorkerClient().getWorkerSettings())
    .then(parseWorkerSettingsSnapshot).catch(() => null);
  return NextResponse.json(report, { headers: { 'Cache-Control': 'no-store' } });
}
