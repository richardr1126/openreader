import { describe, expect, test } from 'vitest';
import { desktopInstallersForTag, desktopVersionFromTag, type DesktopInstaller } from '../../src/lib/shared/changelog';
import { desktopInstallers } from '../../docs-site/src/lib/desktop-installers';
import { pickInstaller } from '../../src/app/(public)/desktop-downloads';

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

describe('Stable AppImage names in the docs feed and download page', () => {
  const asset = (tag: string, name: string) => ({
    name, browser_download_url: `https://github.com/richardr1126/openreader/releases/download/${tag}/${name}`, size: 1,
  });

  test.each(['v5.8.2', 'v5.8.3'])('recognizes both architectures in %s and keeps other installers versioned', (tag) => {
    const version = tag.slice(1);
    const assets = [
      asset(tag, 'OpenReader-Desktop-x86_64.AppImage'),
      asset(tag, 'OpenReader-Desktop-arm64.AppImage'),
      asset(tag, `OpenReader-Desktop-${version}-amd64.deb`),
      asset(tag, `OpenReader-Desktop-${version}-arm64.deb`),
      asset(tag, `OpenReader-Desktop-${version}-arm64.dmg`),
      asset(tag, `OpenReader-Desktop-${version}-x64.exe`),
      asset(tag, `OpenReader-Desktop-${version}-arm64.exe`),
      asset(tag, 'OpenReader-Desktop-5.8.1-x86_64.AppImage'),
      asset(tag, 'OpenReader-Desktop-x64.exe'),
      asset(tag, 'OpenReader-Desktop-unknown.AppImage'),
      asset(tag, 'latest-desktop-linux.yml'),
    ];
    const manifest = desktopInstallers(assets, tag);
    const installers = desktopInstallersForTag(tag, manifest);
    expect(installers.map(item => item.name)).toEqual(assets.slice(0, 7).map(item => item.name));
    for (const [arch, suffix] of [['x64', 'x86_64'], ['arm64', 'arm64']] as const) {
      const preferred = pickInstaller(installers, 'linux', arch);
      expect(preferred?.name).toBe(`OpenReader-Desktop-${suffix}.AppImage`);
      expect(preferred?.url).toBe(asset(tag, preferred!.name).browser_download_url);
    }
  });

  test('historical versioned AppImages still appear; non-release and stale stable URLs do not', () => {
    const tag = 'v5.7.0';
    const old = asset(tag, 'OpenReader-Desktop-5.6.1-x86_64.AppImage');
    const current = asset(tag, 'OpenReader-Desktop-5.7.0-x86_64.AppImage');
    expect(desktopInstallersForTag(tag, desktopInstallers([old, current], tag)).map(i => i.name)).toEqual([current.name]);
    const stable = asset('v5.8.2', 'OpenReader-Desktop-x86_64.AppImage');
    const manifest = desktopInstallers([stable], 'v5.8.2');
    expect(desktopInstallersForTag('v5.8.3', manifest)).toEqual([]);
    expect(desktopInstallers([stable], 'ffmpeg-lgpl-7.1.0')).toEqual([]);
  });
});
