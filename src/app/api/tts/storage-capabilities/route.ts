import { requireAuthContext } from '@/lib/server/auth/auth';
import { getNarrationStorageCapabilities } from '@/lib/server/tts/storage-capabilities';
import type { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const ctx = await requireAuthContext(request);
  if (ctx instanceof Response) return ctx;
  return Response.json(await getNarrationStorageCapabilities(), { headers: { 'Cache-Control': 'private, no-store' } });
}
