'use client';

import type { CSSProperties, ReactNode } from 'react';
import Link from 'next/link';
import type { DesktopInstaller } from '@/lib/shared/changelog';
import { LINKS } from '../links';
import type { DesktopRelease } from '../release-feed';
import { PLATFORMS, PLATFORM_ORDER, formatBytes, installerLabel, pickInstaller } from '../desktop-downloads';
import { useVisitorPlatform } from '../useVisitorPlatform';

const Lit = ({ children }: { children: ReactNode }) => <mark className="lu-mark">{children}</mark>;

export const DownloadGlyph = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
    <path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19.5h14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export function InstallerRow({ installer, showPlatform = false }: { installer: DesktopInstaller; showPlatform?: boolean }) {
  const label = installerLabel(installer);
  return (
    <li>
      <a href={installer.url} className="lu-dl-row">
        <span>{showPlatform ? `${PLATFORMS[installer.platform].name} · ${label}` : label}</span>
        <span className="lu-dl-size">{formatBytes(installer.size)}</span>
        <DownloadGlyph />
      </a>
    </li>
  );
}

function AppleAppCard() {
  return (
    <section id="apple" className="lu-dl-native lu-glass" aria-labelledby="lu-dl-native">
      <div>
        <p className="lu-eyebrow">iPhone · iPad · Mac</p>
        <h2 id="lu-dl-native">OpenReader for <Lit>Apple devices.</Lit></h2>
        <p>
          The native Swift app with on-device voices, optional external providers, and voice cloning.
          No account required. A separate library from OpenReader Desktop.
        </p>
        <div className="lu-actions">
          <a href={LINKS.appStore} target="_blank" rel="noopener noreferrer" className="lu-btn lu-btn-solid">
            Get on the App Store
          </a>
          <a href={LINKS.testflight} target="_blank" rel="noopener noreferrer" className="lu-btn lu-btn-glass">Join TestFlight beta</a>
          <Link href="/ios-privacy" className="lu-btn lu-btn-glass">Privacy</Link>
        </div>
      </div>
      <div className="lu-dl-compat">
        <p className="lu-eyebrow">Compatibility</p>
        <dl>
          <div><dt>iPhone &amp; iPad</dt><dd>iOS / iPadOS 27 or later</dd></div>
          <div><dt>Mac</dt><dd>macOS 27 or later · Apple silicon</dd></div>
        </dl>
      </div>
    </section>
  );
}

export function DesktopDownloads({ latest }: { latest: DesktopRelease | null }) {
  const { os, arch } = useVisitorPlatform();
  const installers = latest?.installers ?? [];
  const desktopOs = os === 'mac' || os === 'windows' || os === 'linux' ? os : null;
  const primary = desktopOs ? pickInstaller(installers, desktopOs, arch) : null;
  const appleVisitor = os === 'mac' || os === 'ios';
  const native = <AppleAppCard />;

  return (
    <>
      <div className="lu-wrap lu-dl-cta lu-in" style={{ '--d': 3 } as CSSProperties}>
        <div className="lu-actions">
          {appleVisitor ? (
            <a href={LINKS.appStore} target="_blank" rel="noopener noreferrer" className="lu-btn lu-btn-solid">
              Get on the App Store
            </a>
          ) : null}
          {primary ? (
            <a href={primary.url} className={appleVisitor ? 'lu-btn lu-btn-glass' : 'lu-btn lu-btn-solid'}>
              <DownloadGlyph />
              Download Desktop for {PLATFORMS[primary.platform].name}
              {!appleVisitor && <span className="lu-dl-btn-size">{formatBytes(primary.size)}</span>}
            </a>
          ) : !latest && !appleVisitor ? (
            <a href={LINKS.releases} target="_blank" rel="noopener noreferrer" className="lu-btn lu-btn-solid">
              Watch GitHub releases
            </a>
          ) : null}
          <a href="#platforms" className="lu-btn lu-btn-glass">All Desktop installers</a>
          {!appleVisitor && <a href="#apple" className="lu-btn lu-btn-glass">iPhone, iPad &amp; Mac app</a>}
        </div>
        <p className="lu-dl-meta">
          {appleVisitor
            ? 'Native app for iPhone, iPad and Apple silicon Macs.'
            : !latest
              ? 'Desktop installers are temporarily unavailable.'
            : primary
              ? `${installerLabel(primary)} · ${PLATFORMS[primary.platform].requirement}`
              : os === 'android'
                ? 'OpenReader Desktop runs on macOS, Windows, and Linux computers.'
                : `Version ${latest.version} for macOS, Windows, and Linux.`}
        </p>
      </div>

      <div className="lu-wrap lu-dl-body">
        {appleVisitor ? native : null}

        <section id="platforms" className="lu-dl-platforms" aria-labelledby="lu-dl-desktop">
          <header className="lu-dl-section-head">
            <h2 id="lu-dl-desktop">OpenReader Desktop</h2>
            {latest && <span className="lu-eyebrow">Version {latest.version}</span>}
          </header>
          <div className="lu-dl-grid">
            {PLATFORM_ORDER.map((platform, i) => {
              const rows = installers.filter((x) => x.platform === platform);
              return (
                <article
                  key={platform}
                  className="lu-dl-card lu-glass lu-reveal"
                  data-current={platform === desktopOs || undefined}
                  style={{ '--i': i } as CSSProperties}
                >
                  <header>
                    <h3>{PLATFORMS[platform].name}</h3>
                    {platform === desktopOs ? <span className="lu-dl-badge">Your system</span> : null}
                  </header>
                  <p>{PLATFORMS[platform].requirement}</p>
                  {rows.length ? (
                    <ul>
                      {rows.map((installer) => <InstallerRow key={installer.name} installer={installer} />)}
                    </ul>
                  ) : (
                    <p className="lu-dl-empty">{latest ? 'No build in this release.' : 'Check GitHub releases for installers.'}</p>
                  )}
                </article>
              );
            })}
          </div>
        </section>

        {appleVisitor ? null : native}
      </div>
    </>
  );
}
