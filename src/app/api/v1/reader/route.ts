import { NextResponse, type NextRequest } from 'next/server';
import { apiRequest } from '@/lib/server/api/request';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { readReaderContext, readSharedLiveReaderContext, readSharedReaderContext } from '@/lib/server/reader/presence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// An app's first reader call waits up to a minute for the user to answer whether to share.
export const maxDuration = 120;

export function GET(request: NextRequest) {
  return apiRequest(request, 'reader:read', async (principal) => {
    const mode = request.nextUrl.searchParams.get('mode');
    if (mode !== null && mode !== 'shared-live' && mode !== 'shared') return apiErrorResponse(400, 'REQUEST_INVALID', 'Unknown reader mode.');
    const context = mode === 'shared-live' ? await readSharedLiveReaderContext(principal)
      : mode === 'shared' ? await readSharedReaderContext(principal) : await readReaderContext(principal);
    if (!context) return apiErrorResponse(404, 'READER_EMPTY', 'No document has been opened yet.');
    return NextResponse.json(context);
  });
}
