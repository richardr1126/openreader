import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findOrSaveArticleDocument } from '../src/article-document.js';

const article = { title: 'A chapter', article: 'The lighthouse shone.', url: 'https://example.org/chapter', language: 'en' };

test('uses the normal document identity rather than importing the same article twice', async () => {
  let saved = null;
  let writes = 0;
  const api = {
    get: async id => {
      if (saved?.id === id) return saved;
      throw Object.assign(new Error('not found'), { status: 404 });
    },
    save: async body => {
      writes += 1;
      assert.equal(body.language, 'en');
      assert.match(body.source.text, /Original page/);
      saved = { id: createHash('sha256').update(body.source.text).digest('hex'), lastModified: 123 };
      return saved;
    },
  };
  assert.deepEqual(await findOrSaveArticleDocument(article, api), { document: saved, reused: false });
  assert.deepEqual(await findOrSaveArticleDocument(article, api), { document: saved, reused: true });
  assert.equal(writes, 1);
});

test('does not replace a document after a lookup failure other than not-found', async () => {
  const failure = Object.assign(new Error('temporarily unavailable'), { status: 503 });
  await assert.rejects(findOrSaveArticleDocument(article, {
    get: async () => { throw failure; },
    save: async () => { throw new Error('unexpected import'); },
  }), failure);
});
