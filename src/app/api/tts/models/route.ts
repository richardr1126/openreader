import { NextRequest, NextResponse } from 'next/server';
import { getAuth } from '@/lib/server/auth/auth';
import { fetchOpenRouterModels } from '@openreader/tts/openrouter';
import { fetchTrustedRouterModels } from '@openreader/tts/trustedrouter';
import { errorResponse } from '@/lib/server/errors/next-response';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const session = await (await getAuth()).api.getSession({ headers: req.headers });
  if (!session?.user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const trustedRouter = req.nextUrl.searchParams.get('provider') === 'trustedrouter';
  try {
    const models = await (trustedRouter ? fetchTrustedRouterModels(req.signal) : fetchOpenRouterModels(req.signal));
    return NextResponse.json({ models }, { headers: { 'Cache-Control': 'private, max-age=300' } });
  } catch {
    const name = trustedRouter ? 'TrustedRouter' : 'OpenRouter';
    return errorResponse(new Error(`${name} speech catalog is unavailable`), {
      apiErrorMessage: `Could not load ${name} models. Retry or enter a model ID.`,
      normalize: { code: 'TTS_MODELS_UNAVAILABLE', errorClass: 'upstream', httpStatus: 502 },
    });
  }
}
