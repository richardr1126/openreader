import type { CSSProperties } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { LINKS } from '../links';
import { getReleaseFeed } from '../release-feed';
import { formatReleaseDate } from '../desktop-downloads';
import { ExtensionDownloads } from './ExtensionDownloads';

export const metadata: Metadata = {
  title: 'OpenReader Browser Extension',
  description: 'Save articles to OpenReader and listen with synchronized highlighting on the original page.',
  alternates: { canonical: '/extension' },
};

export default async function ExtensionPage() {
  const { browserExtensions, latestBrowserExtensionRelease: latest, pastBrowserExtensionReleases } = await getReleaseFeed();
  return (
    <main id="main" className="lu-main lu-dl">
      <header className="lu-wrap lu-policy-head">
        <p className="lu-pill lu-glass lu-in" style={{ '--d': 0 } as CSSProperties}>
          <span className="lu-pill-dot" aria-hidden="true" />
          {latest ? `Browser extension ${latest.version} · Beta · ${formatReleaseDate(latest.publishedAt)}` : 'Browser extension · Beta'}
        </p>
        <h1 className="lu-policy-title lu-in" style={{ '--d': 1 } as CSSProperties}>
          Save the article. <mark className="lu-mark">Listen right there.</mark>
        </h1>
        <p className="lu-lede lu-in" style={{ '--d': 2 } as CSSProperties}>
          Save a page to your library and hear it read aloud, with each word lit up on the page itself.
        </p>
      </header>

      <ExtensionDownloads latest={browserExtensions} past={pastBrowserExtensionReleases} />

      <section className="lu-wrap lu-ext-first" aria-labelledby="extension-connection">
        <h2 id="extension-connection" className="lu-eyebrow">Your first listen</h2>
        <ol>
          <li className="lu-glass"><strong>Connect</strong> Open the extension and connect it to OpenReader or your own instance.</li>
          <li className="lu-glass"><strong>Approve</strong> Sign in and allow document access and audio.</li>
          <li className="lu-glass"><strong>Listen</strong> On an article, choose <em>Save &amp; play on this page</em>.</li>
        </ol>
        <details className="lu-ext-more">
          <summary>Self-hosting, privacy and access</summary>
          <p>On your own instance, an admin turns on <strong>Open OAuth client registration</strong> in Settings → Admin → Features before anyone connects.</p>
          <p>The extension reads the page only when you open it or use its selection menu, and sends it to OpenReader only when you save. Disconnect it any time in <strong>Settings → Connected apps</strong>.</p>
          <p>The extension doesn’t work in private windows.</p>
        </details>
        <p className="lu-dl-foot">
          New releases are on <a href={LINKS.releases} target="_blank" rel="noopener noreferrer">GitHub</a>. What OpenReader stores is in the{' '}
          <Link href="/privacy">privacy policy</Link>.
        </p>
      </section>
    </main>
  );
}
