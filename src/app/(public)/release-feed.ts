import type { BrowserExtensionInstaller, ChangelogManifestEntry, DesktopInstaller } from '@/lib/shared/changelog';
import { desktopInstallersForTag, desktopVersionFromTag, sortManifestEntries } from '@/lib/shared/changelog';
import { extensionBrowsers, extensionDownloads } from '@/lib/shared/browser-extension';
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

export interface BrowserExtensionRelease {
  tag: string;
  version: string;
  publishedAt: string;
  notesUrl: string;
  installers: BrowserExtensionInstaller[];
}

export interface ReleaseFeed {
  stars: number | null;
  /** Releases that carry desktop installers, newest first. */
  desktopReleases: DesktopRelease[];
  browserExtensions: BrowserExtensionInstaller[];
  /** The newest release that carries any extension build. */
  latestBrowserExtensionRelease: { version: string; publishedAt: string } | null;
  /** Older extension downloads, grouped by release rather than browser. */
  pastBrowserExtensionReleases: BrowserExtensionRelease[];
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
  const latest = new Map<BrowserExtensionInstaller['browser'], BrowserExtensionInstaller>();
  const past = new Map<string, BrowserExtensionRelease>();
  const seen = new Set<string>();
  let newest: ReleaseFeed['latestBrowserExtensionRelease'] = null;
  for (const release of releases) {
    if (!Array.isArray(release.browser_extensions)) continue;
    const entries = release.browser_extensions;
    const tag = release.tag_name;
    const encodedTag = encodeURIComponent(tag);
    const version = tag.replace(/^v/, '');
    const fileVersion = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(tag)?.[1];
    for (const browser of extensionBrowsers) {
      const key = `${browser}:${tag}`;
      if (seen.has(key)) continue;
      const { stem, suffix } = extensionDownloads[browser];
      const prefix = `${LINKS.releases}/download/${encodedTag}/`;
      const find = (file: string) => entries.find((entry) => entry?.browser === browser && entry.url === prefix + file);
      const asset = (fileVersion ? find(`${stem}-${fileVersion}${suffix}`) : undefined)
        ?? (browser === 'firefox' ? undefined : find(`${stem}${suffix}`));
      if (!asset) continue;
      seen.add(key);
      newest ??= { version, publishedAt: release.published_at };
      const installer = { browser, url: asset.url, version };
      if (!latest.has(browser)) {
        latest.set(browser, installer);
        continue;
      }
      const group = past.get(tag);
      if (group) {
        group.installers.push(installer);
      } else {
        past.set(tag, {
          tag, version, publishedAt: release.published_at,
          notesUrl: `${LINKS.releases}/tag/${encodedTag}`, installers: [installer],
        });
      }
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
    browserExtensions: extensionBrowsers.flatMap((browser) => {
      const installer = latest.get(browser);
      return installer ? [installer] : [];
    }),
    latestBrowserExtensionRelease: newest,
    pastBrowserExtensionReleases: [...past.values()],
  };
}
