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

async function saveSettings(req: NextRequest, ctx: { params: Promise<{ id: string }> }, appearanceOnly: boolean) {
  try {
    const { id } = await ctx.params;
    const documentId = (id || '').trim().toLowerCase();
    if (!documentId) {
      return NextResponse.json({ error: 'Invalid document id' }, { status: 400 });
    }

    const scope = await resolveOwnedDocumentAccess(req, documentId);
    if (scope instanceof Response) return scope;

    const body = (await req.json().catch(() => null)) as { settings?: unknown; clientUpdatedAtMs?: unknown; expectedOwnerUserId?: unknown } | null;
    // A queued reader edit can reach the server after signing into another
    // account that owns the same content ID. This is a target assertion, not
    // authorization; the authenticated document owner is still authoritative.
    if (body?.expectedOwnerUserId !== undefined && body.expectedOwnerUserId !== scope.ownerUserId) {
      return NextResponse.json({ error: 'The reader account changed before saving.' }, { status: 409 });
    }
    const incoming = mergeDocumentSettings(DEFAULT_DOCUMENT_SETTINGS, body?.settings ?? null);
    const clientUpdatedAtMs = normalizeClientUpdatedAtMs(body?.clientUpdatedAtMs);

    let response = { settings: incoming, clientUpdatedAtMs, applied: true };
    await updateDocumentSettingsRow({ documentId, userId: scope.ownerUserId }, (row) => {
      const previous = parseStored(row?.data);
      if (row && clientUpdatedAtMs < row.clientUpdatedAtMs) {
        response = { settings: previous, clientUpdatedAtMs: row?.clientUpdatedAtMs ?? 0, applied: false };
        return null;
      }
      // The server owns the layout pin; a client snapshot never moves it.
      if (appearanceOnly) {
        const patch = {
          ...(incoming.typography !== undefined ? { typography: incoming.typography } : {}),
          ...(incoming.highlightAppearance !== undefined ? { highlightAppearance: incoming.highlightAppearance } : {}),
          ...(incoming.presentation !== undefined ? { presentation: incoming.presentation } : {}),
          ...(incoming.shareWithApps !== undefined ? { shareWithApps: incoming.shareWithApps } : {}),
          ...(incoming.playbackEq !== undefined ? { playbackEq: incoming.playbackEq } : {}),
        };
        response = { settings: { ...previous, ...patch }, clientUpdatedAtMs, applied: true };
        // Leave the other settings byte-for-byte alone in storage.
        return { data: { ...row?.data, ...patch }, clientUpdatedAtMs };
      }
      const settings: DocumentSettings = { ...preserveDocumentAppearance(incoming, previous), pdfLayout: previous.pdfLayout };
      if (!settings.pdfLayout) delete settings.pdfLayout;
      // The voice endpoint owns this field, not an appearance snapshot.
      if (previous.voiceOverride) settings.voiceOverride = previous.voiceOverride;
      else delete settings.voiceOverride;
      // The reader's playback-only patch owns EQ. A full speech snapshot
      // cannot restore a stale EQ while changing narration settings.
      if (previous.playbackEq !== undefined) settings.playbackEq = previous.playbackEq;
      else delete settings.playbackEq;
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

type SettingsRoute = { params: Promise<{ id: string }> };

export function PUT(req: NextRequest, ctx: SettingsRoute) {
  return saveSettings(req, ctx, false);
}

/** Presentation, sharing and listening EQ are partial changes; this write never touches speech. */
export function PATCH(req: NextRequest, ctx: SettingsRoute) {
  return saveSettings(req, ctx, true);
}
