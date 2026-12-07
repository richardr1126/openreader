import { describe, expect, test } from 'vitest';
import { desktopInstallersForTag, desktopVersionFromTag, type DesktopInstaller } from '../../src/lib/shared/changelog';

describe('Desktop assets for a cutover release', () => {
  const installer = (version: string): DesktopInstaller => ({
    name: `OpenReader-Desktop-${version}-arm64.dmg`,
    url: 'https://example.test/download', size: 1, platform: 'mac', arch: 'arm64', format: '.dmg',
  });
  test('does not surface the old updater asset as the new download', () => {
    expect(desktopInstallersForTag('v5.7.0', [installer('5.6.1'), installer('5.7.0')]))
      .toEqual([installer('5.7.0')]);
  });
  test('recognizes Desktop-only version tags without treating arbitrary tags as releases', () => {
    expect(desktopVersionFromTag('desktop-v5.6.1')).toBe('5.6.1');
    expect(desktopInstallersForTag('desktop-v5.6.1', [installer('5.6.1')])).toEqual([installer('5.6.1')]);
    expect(desktopInstallersForTag('ffmpeg-lgpl-7.1.0', [installer('5.6.1')])).toEqual([]);
  });
});
