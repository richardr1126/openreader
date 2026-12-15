import { repoUrl } from './shared';

const API = `https://api.github.com/repos/${new URL(repoUrl).pathname.slice(1)}`;
export const REVALIDATE_SECONDS = 600;

type GitHubRelease = {
  tag_name: string;
  name: string | null;
  published_at: string | null;
  created_at: string;
  html_url: string;
  prerelease: boolean;
  draft: boolean;
  body: string | null;
  assets: { name: string; size: number; browser_download_url: string }[];
};

async function github<T>(path: string): Promise<T> {
  const token = process.env.GITHUB_TOKEN;
  const response = await fetch(`${API}${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    next: { revalidate: REVALIDATE_SECONDS },
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`);
  return response.json() as Promise<T>;
}

// Desktop installers the download page lists (.github/workflows/desktop.yml).
// The macOS zip, blockmaps and latest*.yml exist only for the updater.
const INSTALLER = /^OpenReader-Desktop-.+\.(dmg|exe|AppImage|deb)$/;
const PLATFORM_BY_EXT: Record<string, string> = {
  dmg: 'mac',
  exe: 'windows',
  AppImage: 'linux',
  deb: 'linux',
};

function desktopInstallers(assets: GitHubRelease['assets'], tag: string) {
  const version = /^(?:desktop-)?v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
  if (!version) return [];
  return assets.flatMap((asset) => {
    // A cutover release also hosts the previous updater’s packages.
    if (!asset.name.startsWith(`OpenReader-Desktop-${version}-`)) return [];
    const extension = INSTALLER.exec(asset.name)?.[1];
    if (!extension) return [];
    return {
      name: asset.name,
      url: asset.browser_download_url,
      size: asset.size,
      platform: PLATFORM_BY_EXT[extension],
      // electron-builder spells x64 as x86_64 for AppImage and amd64 for .deb.
      arch: /[-_.](arm64|aarch64)[-_.]/.test(asset.name) ? 'arm64' : 'x64',
      format: extension === 'AppImage' ? 'AppImage' : `.${extension}`,
    };
  });
}

function browserExtensions(assets: GitHubRelease['assets'], tag: string) {
  const version = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(tag)?.[1];
  return ([
    ['safari', 'OpenReader-Safari', '.dmg'],
    ['chrome', 'OpenReader-Chrome', '.zip'],
    ['firefox', 'OpenReader-Firefox', '.xpi'],
  ] as const).flatMap(([browser, stem, suffix]) => {
    const find = (name: string) => assets.find((asset) => asset.name === name && asset.browser_download_url);
    const asset = (version ? find(`${stem}-${version}${suffix}`) : undefined)
      ?? (browser === 'firefox' ? undefined : find(`${stem}${suffix}`));
    return asset ? [{ browser, url: asset.browser_download_url }] : [];
  });
}

const slug = (tag: string) =>
  tag
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'release';

async function listReleases() {
  const releases: GitHubRelease[] = [];
  for (let page = 1; ; page += 1) {
    const batch = await github<GitHubRelease[]>(`/releases?per_page=100&page=${page}`);
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  return releases
    .filter((release) => !release.draft)
    .map((release) => ({
      path: `changelog/releases/${slug(release.tag_name)}.json`,
      assets: release.assets,
      body: release.body ?? '',
      summary: {
        tag_name: release.tag_name,
        name: release.name || release.tag_name,
        published_at: release.published_at ?? release.created_at,
        html_url: release.html_url,
        prerelease: release.prerelease,
      },
    }))
    .sort((a, b) => Date.parse(b.summary.published_at) - Date.parse(a.summary.published_at));
}

/** The release list that OpenReader's changelog, header and download page read. */
export async function getManifest() {
  const [releases, repo] = await Promise.all([
    listReleases(),
    github<{ stargazers_count: number }>(''),
  ]);
  return {
    generated_at: new Date().toISOString(),
    source: 'github-releases',
    repo: { stars: repo.stargazers_count },
    releases: releases.map(({ summary, path, assets }) => ({
      ...summary,
      body_path: path,
      desktop_installers: desktopInstallers(assets, summary.tag_name),
      browser_extensions: browserExtensions(assets, summary.tag_name),
    })),
  };
}

export async function getRelease(path: string) {
  const release = (await listReleases()).find((entry) => entry.path === path);
  return release ? { ...release.summary, body: release.body } : null;
}
