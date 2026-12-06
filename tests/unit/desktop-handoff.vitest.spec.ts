import { describe, expect, test } from 'vitest';

import { handoffLinksInArgv, handoffPath } from '../../desktop/src/handoff.mjs';

describe('desktop approval links', () => {
  test('resume the original authorize request without the sign-in page signature', () => {
    const signed = new URLSearchParams({
      client_id: 'abc', redirect_uri: 'http://127.0.0.1:43210/callback', response_type: 'code',
      scope: 'documents:read offline_access', state: 's', code_challenge: 'c', code_challenge_method: 'S256',
      resource: 'http://localhost:51234/api/mcp', prompt: 'login consent',
      exp: '1', ba_iat: '2', ba_pl: 'session', sig: 'signature',
    });
    signed.append('ba_param', 'client_id');

    const opened = new URL(handoffPath(`openreader://oauth/authorize?${signed}`)!, 'http://localhost');

    expect(opened.pathname).toBe('/api/auth/oauth2/authorize');
    expect(Object.fromEntries(opened.searchParams)).toEqual({
      client_id: 'abc', redirect_uri: 'http://127.0.0.1:43210/callback', response_type: 'code',
      scope: 'documents:read offline_access', state: 's', code_challenge: 'c', code_challenge_method: 'S256',
      resource: 'http://localhost:51234/api/mcp', prompt: 'consent',
    });
  });

  test('open a device approval with only its code', () => {
    expect(handoffPath('openreader://oauth/device?user_code=ABCD-EFGH&next=/admin')).toBe('/oauth/device?user_code=ABCD-EFGH');
    expect(handoffPath('openreader://oauth/device?user_code=ABCD-EFGH&openreader_reader_controls=1&next=/admin')).toBe('/oauth/device?user_code=ABCD-EFGH&openreader_reader_controls=1');
    expect(handoffPath('openreader://oauth/device?user_code=')).toBe('/oauth/device');
  });

  test('open nothing else', () => {
    for (const link of [
      'openreader://oauth/authorize',
      'openreader://oauth/consent?accept=true',
      'openreader://app/settings',
      'https://oauth/authorize?client_id=abc',
      'not a url',
    ]) expect(handoffPath(link)).toBeNull();
  });

  test('opens only named local library pages or a canonical saved document', () => {
    const id = 'ab'.repeat(32);
    expect(handoffPath('openreader://open/library')).toBe('/app');
    expect(handoffPath('openreader://open/connections')).toBe('/app/settings?section=connected-apps');
    for (const type of ['html', 'epub', 'pdf']) {
      expect(handoffPath(`openreader://open/${type}/${id}`)).toBe(`/${type}/${id}`);
    }
    for (const link of [
      'openreader://open/admin', 'openreader://open/library?next=https://example.org',
      'openreader://open/pdf/short', 'openreader://open/pdf/%2Fadmin',
      `openreader://open/pdf/${id}#foo`, 'openreader://login@open/library'
    ]) expect(handoffPath(link)).toBeNull();
  });

  test('come from the command line on Windows and Linux', () => {
    expect(handoffLinksInArgv(['--flag', '/tmp/book.epub', 'openreader://oauth/device?user_code=X'])).toEqual(['openreader://oauth/device?user_code=X']);
  });
});
