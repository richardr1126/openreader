'use client';

import { useSyncExternalStore } from 'react';
import type { BrowserExtensionInstaller } from '@/lib/shared/changelog';
import { supportedExtensionBrowser } from '@/lib/shared/browser-extension';

const options = [
  { browser: 'safari', label: 'Safari on Mac', button: 'Download Safari companion',
    note: 'A small Mac app that installs the Safari extension. It does not install the desktop reader.',
    steps: [
      <>Open the disk image and drag <strong>OpenReader for Safari</strong> to Applications.</>,
      <>Open the companion, then enable OpenReader in <strong>Safari → Settings → Extensions</strong>.</>,
    ] },
  { browser: 'chrome', label: 'Chrome', button: 'Download Chrome beta ZIP',
    note: 'An unpacked beta build, not a Chrome Web Store install.',
    steps: [
      <>Unzip the download and keep the folder somewhere you won’t delete it.</>,
      <>Go to <code>chrome://extensions</code>, turn on <strong>Developer mode</strong>, then choose <strong>Load unpacked</strong> and select that folder.</>,
    ] },
] as const;

const subscribe = () => () => {};
const activeBrowser = () => supportedExtensionBrowser(navigator.userAgent, navigator.maxTouchPoints);
const serverBrowser = () => null;

export function ExtensionOptions({ downloads }: { downloads: BrowserExtensionInstaller[] }) {
  const browser = useSyncExternalStore(subscribe, activeBrowser, serverBrowser);
  const ordered = browser === 'chrome' ? [options[1], options[0]] : options;
  return (
    <section className="lu-wrap lu-extension-options" aria-label="Browser extension downloads">
      {ordered.map((item) => {
        const download = downloads.find((entry) => entry.browser === item.browser);
        return <article className="lu-glass lu-extension-option" key={item.browser}>
          <h2>{item.label}</h2>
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
