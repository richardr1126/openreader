import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { expect, type Page } from '@playwright/test';

export type ApiDocument = { id: string; name: string; webUrl: string };

/**
 * Adds a file through the public API with the page's session, as a connected
 * app would, for journeys whose subject is not the library's upload UI.
 * A DOCX answers 202 and becomes its PDF once the worker converts it.
 */
export async function addDocumentFile(page: Page, file: string): Promise<ApiDocument> {
  const bytes = await readFile(file);
  const prepared = await page.request.post('/api/v1/uploads', { data: { name: basename(file), size: bytes.length } });
  expect(prepared.status()).toBe(201);
  const upload = await prepared.json() as { id: string; url: string; headers: Record<string, string> };
  const transfer = await page.request.put(upload.url, { headers: upload.headers, data: bytes });
  expect(transfer.ok()).toBe(true);

  const created = await page.request.post('/api/v1/documents', { data: { source: { type: 'upload', uploadId: upload.id } } });
  expect([201, 202]).toContain(created.status());
  const body = await created.json() as ApiDocument & { statusUrl?: string };
  if (created.status() === 201) return body;

  let document: ApiDocument | undefined;
  await expect.poll(async () => {
    const status = await (await page.request.get(body.statusUrl!)).json() as { status: string; document?: ApiDocument };
    document = status.document;
    return status.status;
  }, { timeout: 60_000 }).toBe('ready');
  return document!;
}

/** Opens a document's reader at its own address and waits for its title. */
export async function openReader(page: Page, document: ApiDocument, readyTimeout = 60_000) {
  await page.goto(new URL(document.webUrl).pathname);
  await expect(page.getByRole('heading', { name: document.name, exact: true })).toBeVisible({ timeout: readyTimeout });
}
