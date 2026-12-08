import type { BrowserExtensionInstaller, ChangelogManifestEntry, DesktopInstaller } from '@/lib/shared/changelog';
import { desktopInstallersForTag, desktopVersionFromTag, sortManifestEntries } from '@/lib/shared/changelog';
import { LINKS } from './links';

/**
 * The public pages read the official docs changelog feed
 * (docs-site/src/lib/releases.ts), never the GitHub API: the docs site makes the
 * only GitHub calls, and every instance reads one cached file. It is the
 * project's feed regardless of the instance's own changelog setting, because the
 * desktop builds are the project's. Any failure renders without it.
 */
const REVALIDATE_SECONDS = 3600;
const TIMEOUT_MS = 5000;

export interface DesktopRelease {
  version: string;
  publishedAt: string;
  notesUrl: string;
  installers: DesktopInstaller[];
}

export interface ReleaseFeed {
  stars: number | null;
  /** Releases that carry desktop installers, newest first. */
  desktopReleases: DesktopRelease[];
  browserExtensions: BrowserExtensionInstaller[];
}

interface FeedDocument {
  repo?: { stars?: unknown };
  releases?: ChangelogManifestEntry[];
}

export async function getReleaseFeed(): Promise<ReleaseFeed> {
  let doc: FeedDocument | null = null;
  try {
    const response = await fetch(LINKS.releaseFeed, {
      next: { revalidate: REVALIDATE_SECONDS },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) doc = (await response.json()) as FeedDocument;
  } catch {
    doc = null;
  }

  const stars = doc?.repo?.stars;
  const releases = Array.isArray(doc?.releases) ? sortManifestEntries(doc.releases) : [];
  const browserExtensions: BrowserExtensionInstaller[] = [];
  for (const browser of ['safari', 'chrome'] as const) {
    for (const release of releases) {
      const entries = Array.isArray(release.browser_extensions) ? release.browser_extensions : [];
      const version = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(release.tag_name)?.[1];
      const [stem, suffix] = browser === 'safari' ? ['OpenReader-Safari', '.dmg'] : ['OpenReader-Chrome', '.zip'];
      const prefix = `${LINKS.releases}/download/${encodeURIComponent(release.tag_name)}/`;
      const find = (file: string) => entries.find((entry) => entry?.browser === browser && entry.url === prefix + file);
      const asset = (version ? find(`${stem}-${version}${suffix}`) : undefined) ?? find(`${stem}${suffix}`);
      if (!asset) continue;
      browserExtensions.push({ browser, url: asset.url, version: release.tag_name.replace(/^v/, '') });
      break;
    }
  }
  return {
    stars: typeof stars === 'number' && Number.isFinite(stars) ? stars : null,
    desktopReleases: releases.flatMap((r) => {
      if (r.prerelease || !Array.isArray(r.desktop_installers)) return [];
      const version = desktopVersionFromTag(r.tag_name);
      const installers = desktopInstallersForTag(r.tag_name, r.desktop_installers);
      return version && installers.length ? [{ version, publishedAt: r.published_at, notesUrl: r.html_url, installers }] : [];
    }),
    browserExtensions,
  };
}
