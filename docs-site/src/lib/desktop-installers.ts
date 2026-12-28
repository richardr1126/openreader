// Desktop installers the download page lists (.github/workflows/desktop.yml).
// The macOS zip, blockmaps and latest*.yml exist only for the updater.
const INSTALLER = /^OpenReader-Desktop-.+\.(dmg|exe|AppImage|deb)$/;
const STABLE_APPIMAGE = /^OpenReader-Desktop-(x86_64|arm64)\.AppImage$/;
const PLATFORM_BY_EXT = {
  dmg: 'mac',
  exe: 'windows',
  AppImage: 'linux',
  deb: 'linux',
} as const;

type Asset = { name: string; size: number; browser_download_url: string };

export function desktopInstallers(assets: Asset[], tag: string) {
  const version = /^(?:desktop-)?v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
  if (!version) return [];
  return assets.flatMap((asset) => {
    // A cutover release also hosts the previous updater’s packages. Stable
    // AppImages instead take their version from this release's scoped URL.
    if (!asset.name.startsWith(`OpenReader-Desktop-${version}-`)
      && !(STABLE_APPIMAGE.test(asset.name)
        && asset.browser_download_url.endsWith(`/releases/download/${tag}/${asset.name}`))) return [];
    const extension = INSTALLER.exec(asset.name)?.[1] as keyof typeof PLATFORM_BY_EXT | undefined;
    if (!extension) return [];
    return {
      name: asset.name,
      url: asset.browser_download_url,
      size: asset.size,
      platform: PLATFORM_BY_EXT[extension],
      // electron-builder spells x64 as x86_64 for AppImage and amd64 for .deb.
      arch: (/[-_.](arm64|aarch64)[-_.]/.test(asset.name) ? 'arm64' : 'x64') as 'arm64' | 'x64',
      format: extension === 'AppImage' ? 'AppImage' : `.${extension}`,
    };
  });
}
