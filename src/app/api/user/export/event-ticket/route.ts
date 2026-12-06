import { NextRequest, NextResponse } from 'next/server';
import { getComputeWorkerClient, isComputeWorkerAvailable } from '@/lib/server/compute-worker/client';
import { operationEventTicketResponse } from '@/lib/server/compute-worker/operation-event-ticket';
import { errorResponse } from '@/lib/server/errors/next-response';
import { createRequestLogger } from '@/lib/server/logger';
import { getAuth } from '@/lib/server/auth/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const { logger } = createRequestLogger({
    route: '/api/user/export/event-ticket',
    request,
  });
  try {
    if (!isComputeWorkerAvailable()) {
      return NextResponse.json(
        { error: 'Compute worker is required for account export.' },
        { status: 503 },
      );
    }

    const opId = request.nextUrl.searchParams.get('opId')?.trim() ?? '';
    if (!opId) return NextResponse.json({ error: 'opId is required' }, { status: 400 });

    const session = await (await getAuth()).api.getSession({ headers: request.headers });
    if (!session?.user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const operation = await getComputeWorkerClient().getOperation(opId);
    if (!operation) return NextResponse.json({ error: 'Operation not found' }, { status: 404 });
    if (operation.subject.kind !== 'account_export') {
      return NextResponse.json({ error: 'Operation does not belong to this account export' }, { status: 403 });
    }
    if (
      operation.subject.storageUserId !== session.user.id
      || operation.subject.namespace !== null
    ) {
      return NextResponse.json({ error: 'Operation does not belong to this account export' }, { status: 403 });
    }

    return operationEventTicketResponse(opId);
  } catch (error) {
    return errorResponse(error, {
      logger,
      event: 'user.export.events_failed',
      msg: 'Failed to authorize account export events',
      apiErrorMessage: 'Failed to authorize account export events',
      normalize: { code: 'USER_EXPORT_EVENTS_FAILED', errorClass: 'upstream' },
    });
  }
}
