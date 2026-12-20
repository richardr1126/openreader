'use client';

import type { CSSProperties, ReactNode } from 'react';
import { useSyncExternalStore } from 'react';
import type { BrowserExtensionInstaller } from '@/lib/shared/changelog';
import { extensionBrowsers, extensionDownloads, supportedExtensionBrowser } from '@/lib/shared/browser-extension';
import { formatReleaseDate } from '../desktop-downloads';
import { DownloadGlyph } from '../download/DesktopDownloads';
import type { BrowserExtensionRelease } from '../release-feed';

type Browser = BrowserExtensionInstaller['browser'];

const BROWSERS: Record<Browser, { short: string; file: string; about: string; steps: ReactNode[] }> = {
  chrome: {
    short: 'Chrome',
    file: 'Chrome beta ZIP',
    about: 'An unpacked beta, loaded from Chrome’s extensions page.',
    steps: [
      <>Unzip the download and keep the folder somewhere you won’t delete it.</>,
      <>Go to <code>chrome://extensions</code>, turn on <strong>Developer mode</strong>, then choose <strong>Load unpacked</strong> and select that folder.</>,
    ],
  },
  safari: {
    short: 'Safari',
    file: 'Safari companion app',
    about: 'A small Mac app that adds the extension to Safari. It doesn’t install the desktop reader.',
    steps: [
      <>Open the disk image and drag <strong>OpenReader for Safari</strong> to Applications.</>,
      <>Open the companion, then enable OpenReader in <strong>Safari → Settings → Extensions</strong>.</>,
    ],
  },
  firefox: {
    short: 'Firefox',
    file: 'Firefox add-on',
    about: 'A Mozilla-signed add-on for desktop Firefox 140 or later.',
    steps: [
      <>Open the download link in Firefox and confirm the installation when prompted.</>,
    ],
  },
};

const subscribe = () => () => {};
const activeBrowser = () => supportedExtensionBrowser(navigator.userAgent, navigator.maxTouchPoints);
const serverBrowser = () => null;

function ExtensionRow({ installer, label }: { installer: BrowserExtensionInstaller; label: string }) {
  return (
    <li>
      <a href={installer.url} className="lu-dl-row">
        <span>{label}</span>
        {installer.version ? <span className="lu-dl-size">{installer.version}</span> : null}
        <DownloadGlyph />
      </a>
    </li>
  );
}

/** The visitor's browser first, with the other browsers and past builds a scroll away. */
export function ExtensionDownloads({ latest, past }: { latest: BrowserExtensionInstaller[]; past: BrowserExtensionRelease[] }) {
  const browser = useSyncExternalStore(subscribe, activeBrowser, serverBrowser);
  const newest = (target: Browser) => latest.find((installer) => installer.browser === target);
  const primary = browser ? newest(browser) : undefined;
  const order: Browser[] = browser ? [browser, ...extensionBrowsers.filter((item) => item !== browser)] : [...extensionBrowsers];

  return (
    <>
      <div className="lu-wrap lu-dl-cta lu-in" style={{ '--d': 3 } as CSSProperties}>
        <div className="lu-actions">
          {browser && primary ? (
            <a href={primary.url} className="lu-btn lu-btn-solid">
              <DownloadGlyph />
              Download for {BROWSERS[browser].short}
            </a>
          ) : null}
          <a href="#browsers" className="lu-btn lu-btn-glass">All browsers</a>
        </div>
        <p className="lu-dl-meta">
          {browser && primary
            ? BROWSERS[browser].about
            : latest.length
              ? 'The beta runs in Chrome, Firefox, and Safari on a Mac.'
              : 'The beta download isn’t available yet.'}
        </p>
      </div>

      <section id="browsers" className="lu-wrap lu-dl-grid lu-ext-grid" aria-label="Browser extension downloads">
        {order.map((target, i) => {
          const installer = newest(target);
          return (
            <article
              key={target}
              className="lu-dl-card lu-glass lu-reveal"
              data-current={target === browser || undefined}
              style={{ '--i': i } as CSSProperties}
            >
              <header>
                <h2>{extensionDownloads[target].label}</h2>
                {target === browser ? <span className="lu-dl-badge">Your browser</span> : null}
              </header>
              <p>{BROWSERS[target].about}</p>
              {installer ? (
                <>
                  <ul><ExtensionRow installer={installer} label={BROWSERS[target].file} /></ul>
                  <details className="lu-ext-more">
                    <summary>Install steps</summary>
                    <ol>{BROWSERS[target].steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
                  </details>
                </>
              ) : (
                <p className="lu-dl-empty">The beta download isn’t available yet.</p>
              )}
            </article>
          );
        })}
      </section>

      {past.length ? (
        <section className="lu-wrap lu-dl-past lu-ext-past" aria-labelledby="extension-past">
          <header>
            <h2 id="extension-past" className="lu-eyebrow">Past versions</h2>
          </header>
          <ol>
            {past.map((release) => (
              <li key={release.tag}>
                <details className="lu-dl-release lu-glass">
                  <summary>
                    <strong>{release.version}</strong>
                    <span>{formatReleaseDate(release.publishedAt)}</span>
                  </summary>
                  <ul>
                    {release.installers.map((installer) => (
                      <ExtensionRow key={installer.browser} installer={installer} label={BROWSERS[installer.browser].file} />
                    ))}
                  </ul>
                  <a href={release.notesUrl} target="_blank" rel="noopener noreferrer" className="lu-dl-notes">
                    Release notes
                  </a>
                </details>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </>
  );
}
