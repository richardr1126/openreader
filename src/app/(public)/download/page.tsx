import type { CSSProperties } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { LINKS } from '../links';
import { getReleaseFeed } from '../release-feed';
import { PLATFORM_ORDER, formatReleaseDate } from '../desktop-downloads';
import { DesktopDownloads, InstallerRow } from './DesktopDownloads';

export const metadata: Metadata = {
  title: 'Download OpenReader',
  description:
    'Download OpenReader for iPhone, iPad, and Mac on the App Store, or install OpenReader Desktop for macOS, Windows, and Linux.',
  alternates: { canonical: '/download' },
  robots: { index: true, follow: true },
};

export default async function DownloadPage() {
  const { desktopReleases } = await getReleaseFeed();
  const [latest = null, ...older] = desktopReleases;

  return (
    <main id="main" className="lu-main lu-dl">
      <header className="lu-wrap lu-policy-head">
        <p className="lu-pill lu-glass lu-in" style={{ '--d': 0 } as CSSProperties}>
          <span className="lu-pill-dot" aria-hidden="true" />
          macOS · Windows · Linux · iPhone · iPad
        </p>
        <h1 className="lu-policy-title lu-in" style={{ '--d': 1 } as CSSProperties}>
          Your reading room, <mark className="lu-mark">on your devices.</mark>
        </h1>
        <p className="lu-lede lu-in" style={{ '--d': 2 } as CSSProperties}>
          Read along, listen offline with local voices, and export audiobooks. Choose the native Apple app or
          OpenReader Desktop. No server or account to set up.
        </p>
      </header>

      <DesktopDownloads latest={latest} />

      <section className="lu-wrap lu-dl-past" aria-labelledby="lu-dl-past">
        <header>
          <h2 id="lu-dl-past" className="lu-eyebrow">Past Desktop versions</h2>
          <div className="lu-actions">
            {latest ? (
              <a href={latest.notesUrl} target="_blank" rel="noopener noreferrer" className="lu-btn lu-btn-glass lu-btn-sm">
                {latest.version} release notes
              </a>
            ) : null}
            <a href={LINKS.releases} target="_blank" rel="noopener noreferrer" className="lu-btn lu-btn-glass lu-btn-sm">
              All releases on GitHub
            </a>
          </div>
        </header>
        {older.length ? (
          <ol>
            {older.map((release) => (
              <li key={release.version}>
                <details className="lu-dl-release lu-glass">
                  <summary>
                    <strong>{release.version}</strong>
                    <span>{formatReleaseDate(release.publishedAt)}</span>
                  </summary>
                  <ul>
                    {PLATFORM_ORDER.flatMap((platform) =>
                      release.installers
                        .filter((i) => i.platform === platform)
                        .map((installer) => <InstallerRow key={installer.name} installer={installer} showPlatform />),
                    )}
                  </ul>
                  <a href={release.notesUrl} target="_blank" rel="noopener noreferrer" className="lu-dl-notes">
                    Release notes
                  </a>
                </details>
              </li>
            ))}
          </ol>
        ) : (
          <p className="lu-dl-empty">Earlier desktop builds will be listed here.</p>
        )}
        <p className="lu-dl-foot">
          What the app sends over the network, and when, is in the{' '}
          <Link href="/desktop-privacy">desktop app privacy policy</Link>. Voices, updates, and where your
          library is stored are covered in the{' '}
          <a href={LINKS.desktopDocs} target="_blank" rel="noopener noreferrer">desktop app docs</a>.
        </p>
      </section>
    </main>
  );
}
