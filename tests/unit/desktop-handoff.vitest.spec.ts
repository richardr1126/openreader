import { describe, expect, test } from 'vitest';

import { handoffLinksInArgv, handoffPath } from '../../desktop/src/handoff.mjs';
import { desktopSigningOptions, MAC_DESKTOP_BUNDLE_ID, MAC_UPDATE_SIGNING_ID } from '../../desktop/scripts/mac-sign.mjs';

describe('desktop approval links', () => {
  test('resume the original authorize request without the sign-in page signature', () => {
    const signed = new URLSearchParams({
      client_id: 'abc', redirect_uri: 'http://127.0.0.1:43210/callback', response_type: 'code',
      scope: 'documents:read offline_access', state: 's', code_challenge: 'c', code_challenge_method: 'S256',
      resource: 'http://localhost:51234/api/mcp', prompt: 'login consent',
      exp: '1', ba_iat: '2', ba_pl: 'session', sig: 'signature',
    });
    signed.append('ba_param', 'client_id');

    const opened = new URL(handoffPath(`openreader-desktop://oauth/authorize?${signed}`)!, 'http://localhost');

    expect(opened.pathname).toBe('/api/auth/oauth2/authorize');
    expect(Object.fromEntries(opened.searchParams)).toEqual({
      client_id: 'abc', redirect_uri: 'http://127.0.0.1:43210/callback', response_type: 'code',
      scope: 'documents:read offline_access', state: 's', code_challenge: 'c', code_challenge_method: 'S256',
      resource: 'http://localhost:51234/api/mcp', prompt: 'consent',
    });
  });

  test('open a device approval with only its code', () => {
    expect(handoffPath('openreader-desktop://oauth/device?user_code=ABCD-EFGH&next=/admin')).toBe('/oauth/device?user_code=ABCD-EFGH');
    expect(handoffPath('openreader-desktop://oauth/device?user_code=ABCD-EFGH&openreader_reader_controls=1&next=/admin')).toBe('/oauth/device?user_code=ABCD-EFGH&openreader_reader_controls=1');
    expect(handoffPath('openreader-desktop://oauth/device?user_code=')).toBe('/oauth/device');
  });

  test('open nothing else', () => {
    for (const link of [
      'openreader-desktop://oauth/authorize',
      'openreader-desktop://oauth/consent?accept=true',
      'openreader-desktop://app/settings',
      'https://oauth/authorize?client_id=abc',
      'openreader://oauth/authorize?client_id=abc',
      'not a url',
    ]) expect(handoffPath(link)).toBeNull();
  });

  test('opens only named local library pages or a canonical saved document', () => {
    const id = 'ab'.repeat(32);
    expect(handoffPath('openreader-desktop://open/library')).toBe('/app');
    expect(handoffPath('openreader-desktop://open/connections')).toBe('/app/settings?section=connected-apps');
    for (const type of ['html', 'epub', 'pdf']) {
      expect(handoffPath(`openreader-desktop://open/${type}/${id}`)).toBe(`/${type}/${id}`);
    }
    expect(handoffPath(`openreader-desktop://open/pdf/${id}?page=8&at=para%3A7&next=%2Fadmin`))
      .toBe(`/pdf/${id}?at=para%3A7&page=8`);
    expect(handoffPath(`openreader-desktop://open/pdf/${id}?page=-2&at=a&at=b`)).toBe(`/pdf/${id}`);
    expect(handoffPath(`openreader-desktop://open/epub/${id}?at=sentence&page=8`)).toBe(`/epub/${id}?at=sentence`);
    for (const link of [
      'openreader-desktop://open/admin', 'openreader-desktop://open/library?next=https://example.org',
      'openreader-desktop://open/pdf/short', 'openreader-desktop://open/pdf/%2Fadmin',
      `openreader-desktop://open/pdf/${id}#foo`, 'openreader-desktop://login@open/library'
    ]) expect(handoffPath(link)).toBeNull();
  });

  test('come from the command line on Windows and Linux', () => {
    expect(handoffLinksInArgv(['--flag', '/tmp/book.epub', 'openreader-desktop://oauth/device?user_code=X'])).toEqual(['openreader-desktop://oauth/device?user_code=X']);
  });
});

test('only the outer Mac app keeps the legacy signing identity', () => {
  const app = '/tmp/OpenReader Desktop.app';
  const nested = app + '/Contents/Frameworks/OpenReader Desktop Helper.app';
  const defaults = { hardenedRuntime: true, additionalArguments: ['--verbose'] };
  const options = desktopSigningOptions({ app, keychain: 'build.keychain', optionsForFile: () => defaults });
  expect(MAC_DESKTOP_BUNDLE_ID).toBe('dev.richardr.openreader.desktop');
  expect(MAC_UPDATE_SIGNING_ID).toBe('dev.richardr.openreader');
  expect(options.keychain).toBe('build.keychain');
  expect(options.optionsForFile(app)).toEqual({
    ...defaults, additionalArguments: ['--verbose', '--identifier', MAC_UPDATE_SIGNING_ID],
  });
  expect(options.optionsForFile(nested)).toBe(defaults);
  expect(defaults.additionalArguments).toEqual(['--verbose']);
});
