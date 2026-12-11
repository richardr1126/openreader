'use client';

import { useSyncExternalStore } from 'react';
import type { BrowserExtensionInstaller } from '@/lib/shared/changelog';
import { extensionDownloads, supportedExtensionBrowser } from '@/lib/shared/browser-extension';

const options = [
  { browser: 'safari', button: 'Download Safari companion',
    note: 'A small Mac app that installs the Safari extension. It does not install the desktop reader.',
    steps: [
      <>Open the disk image and drag <strong>OpenReader for Safari</strong> to Applications.</>,
      <>Open the companion, then enable OpenReader in <strong>Safari → Settings → Extensions</strong>.</>,
    ] },
  { browser: 'chrome', button: 'Download Chrome beta ZIP',
    note: 'An unpacked beta build, not a Chrome Web Store install.',
    steps: [
      <>Unzip the download and keep the folder somewhere you won’t delete it.</>,
      <>Go to <code>chrome://extensions</code>, turn on <strong>Developer mode</strong>, then choose <strong>Load unpacked</strong> and select that folder.</>,
    ] },
  { browser: 'firefox', button: 'Download for Firefox',
    note: 'A Mozilla-signed add-on for desktop Firefox 140 or later.',
    steps: [
      <>Open the download link in Firefox and confirm the installation when prompted.</>,
    ] },
] as const;

const subscribe = () => () => {};
const activeBrowser = () => supportedExtensionBrowser(navigator.userAgent, navigator.maxTouchPoints);
const serverBrowser = () => null;

export function ExtensionOptions({ downloads }: { downloads: BrowserExtensionInstaller[] }) {
  const browser = useSyncExternalStore(subscribe, activeBrowser, serverBrowser);
  const first = options.find(item => item.browser === browser);
  const ordered = first ? [first, ...options.filter(item => item !== first)] : options;
  return (
    <section className="lu-wrap lu-extension-options" aria-label="Browser extension downloads">
      {ordered.map((item) => {
        const download = downloads.find((entry) => entry.browser === item.browser);
        return <article className="lu-glass lu-extension-option" key={item.browser}>
          <h2>{extensionDownloads[item.browser].label}</h2>
          <p>{item.note}</p>
          {download ? <>
            <a className="lu-btn lu-btn-solid lu-btn-sm" href={download.url}>{item.button}</a>
            <ol>{item.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
          </> : <p className="lu-dl-empty">The beta download isn’t available yet.</p>}
        </article>;
      })}
    </section>
  );
}
