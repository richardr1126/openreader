import { NextRequest, NextResponse } from 'next/server';
import { requireAdminContext } from '@/lib/server/auth/admin';
import { updateTask } from '@/lib/server/tasks/engine';
import { TASK_REGISTRY } from '@/lib/server/tasks/registry';
import { parseTaskSettingsPatch } from '@/lib/server/tasks/settings';

export const dynamic = 'force-dynamic';

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ key: string }> },
): Promise<Response> {
  const ctx = await requireAdminContext(req);
  if (ctx instanceof Response) return ctx;

  const { key } = await params;
  if (!Object.hasOwn(TASK_REGISTRY, key)) {
    return NextResponse.json({ error: 'Unknown task' }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const result = parseTaskSettingsPatch(body);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
  const { patch } = result;
  await updateTask(key, patch);
  return NextResponse.json({ ok: true });
}
