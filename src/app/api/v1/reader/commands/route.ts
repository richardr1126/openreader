import { NextResponse, type NextRequest } from 'next/server';
import { readApiJson } from '@/lib/server/api/body';
import { apiRequest } from '@/lib/server/api/request';
import { commandReader, parseReaderCommand } from '@/lib/server/reader/presence';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 4 * 1024;

export function POST(request: NextRequest) {
  return apiRequest(request, 'reader:control', async (principal) => {
    const command = parseReaderCommand(await readApiJson(request, MAX_BODY_BYTES));
    return NextResponse.json(await commandReader(principal, command), { headers: { 'Cache-Control': 'private, no-store' } });
  });
}
