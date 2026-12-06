import { NextRequest, NextResponse } from 'next/server';
import { resolveOwnedDocumentAccess } from '@/lib/server/documents/access';
import { mergeDocumentSettings, preserveDocumentAppearance } from '@/lib/shared/document-settings';
import { DEFAULT_DOCUMENT_SETTINGS, type DocumentSettings } from '@/types/document-settings';
import { coerceTimestampMs, nowTimestampMs } from '@/lib/shared/timestamps';
import { updateDocumentSettingsRow } from '@/lib/server/documents/settings-row';
import { errorToLog, serverLogger } from '@/lib/server/logger';
import { errorResponse } from '@/lib/server/errors/next-response';

export const dynamic = 'force-dynamic';

function normalizeClientUpdatedAtMs(value: unknown): number {
  const normalized = coerceTimestampMs(value, nowTimestampMs());
  if (normalized <= 0) return nowTimestampMs();
  return normalized;
}

function parseStored(value: unknown): DocumentSettings {
  if (typeof value === 'string') {
    try {
      return mergeDocumentSettings(DEFAULT_DOCUMENT_SETTINGS, JSON.parse(value));
    } catch {
      return mergeDocumentSettings(DEFAULT_DOCUMENT_SETTINGS, null);
    }
  }
  return mergeDocumentSettings(DEFAULT_DOCUMENT_SETTINGS, value);
}

export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const documentId = (id || '').trim().toLowerCase();
    if (!documentId) {
      return NextResponse.json({ error: 'Invalid document id' }, { status: 400 });
    }

    const scope = await resolveOwnedDocumentAccess(req, documentId);
    if (scope instanceof Response) return scope;

    const body = (await req.json().catch(() => null)) as { settings?: unknown; clientUpdatedAtMs?: unknown; voiceChange?: unknown } | null;
    const voiceChange = body?.voiceChange;
    if (voiceChange !== undefined && (!voiceChange || typeof voiceChange !== 'object' || !('expected' in voiceChange))) {
      return NextResponse.json({ error: 'A voice change must include the previously loaded voice override.' }, { status: 400 });
    }
    const expectedVoice = voiceChange && 'expected' in voiceChange
      ? mergeDocumentSettings(DEFAULT_DOCUMENT_SETTINGS, { voiceOverride: voiceChange.expected }).voiceOverride : undefined;
    const incoming = mergeDocumentSettings(DEFAULT_DOCUMENT_SETTINGS, body?.settings ?? null);
    const clientUpdatedAtMs = normalizeClientUpdatedAtMs(body?.clientUpdatedAtMs);

    let response = { settings: incoming, clientUpdatedAtMs, applied: true };
    await updateDocumentSettingsRow({ documentId, userId: scope.ownerUserId }, (row) => {
      const previous = parseStored(row?.data);
      // Appearance and other reader saves carry a snapshot, not a voice edit.
      // An explicit voice edit may only replace the value its caller saw;
      // a delayed request must not undo a newer edit made in the extension.
      const staleVoice = voiceChange !== undefined
        && JSON.stringify(expectedVoice) !== JSON.stringify(previous.voiceOverride);
      if (staleVoice || (row && clientUpdatedAtMs < row.clientUpdatedAtMs)) {
        response = { settings: previous, clientUpdatedAtMs: row?.clientUpdatedAtMs ?? 0, applied: false };
        return null;
      }
      // The server owns the layout pin; a client snapshot never moves it.
      const settings: DocumentSettings = { ...preserveDocumentAppearance(incoming, previous), pdfLayout: previous.pdfLayout };
      if (!settings.pdfLayout) delete settings.pdfLayout;
      if (voiceChange === undefined) {
        if (previous.voiceOverride) settings.voiceOverride = previous.voiceOverride;
        else delete settings.voiceOverride;
      }
      response = { settings, clientUpdatedAtMs, applied: true };
      return { data: settings as unknown as Record<string, unknown>, clientUpdatedAtMs };
    });
    return NextResponse.json(response);
  } catch (error) {
    serverLogger.error({
      event: 'documents.settings.update.failed',
      error: errorToLog(error),
    }, 'Failed to update document settings');
    return errorResponse(error, {
      apiErrorMessage: 'Failed to update document settings',
      normalize: { code: 'DOCUMENTS_SETTINGS_UPDATE_FAILED', errorClass: 'db' },
    });
  }
}
