import { createImport } from './capture-model.js';

/**
 * Resolve the actual library document. Re-importing the same content can
 * rename it, change its folder or replace its playback version; look it up
 * by the same SHA-256 identity the normal upload pipeline uses instead.
 */
export async function findOrSaveArticleDocument(article, api) {
  const draft = createImport({ mode: 'article', name: article.title, text: article.article, url: article.url, folderId: article.folderId });
  const bytes = new TextEncoder().encode(draft.source.text);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const id = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  let existing;
  try {
    existing = await api.get(id);
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  if (existing) return { document: existing, reused: true };
  if (article.language) draft.language = article.language;
  const created = await api.save(draft);
  if (created?.id !== id) throw new Error('OpenReader did not return the captured document.');
  return { document: created, reused: false };
}
