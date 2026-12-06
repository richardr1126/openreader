import type { Metadata } from 'next';
import Link from 'next/link';
import { getReleaseFeed } from '../release-feed';
import { ExtensionOptions } from './ExtensionOptions';

export const metadata: Metadata = {
  title: 'OpenReader Browser Extension',
  description: 'Save articles to OpenReader and listen with synchronized highlighting on the original page.',
  alternates: { canonical: '/extension' },
};

export default async function ExtensionPage() {
  const { browserExtensions } = await getReleaseFeed();
  return (
    <main id="main" className="lu-main lu-dl">
      <header className="lu-wrap lu-policy-head lu-extension-head">
        <p className="lu-eyebrow">Browser extension · Beta</p>
        <h1 className="lu-policy-title">Save the article. <span>Listen right there.</span></h1>
        <p className="lu-lede">Save an article to your OpenReader library and hear it while the spoken words light up on the original page.</p>
      </header>
      <ExtensionOptions downloads={browserExtensions} />
      <section className="lu-wrap lu-extension-connection" aria-labelledby="extension-connection">
        <h2 id="extension-connection" className="lu-eyebrow">Your first listen</h2>
        <ol>
          <li>Open the extension and choose <strong>Connect</strong>. Use the default OpenReader address or enter the address of your instance.</li>
          <li>Open the approval page, sign in, and allow document access and audio generation. Remote control of an OpenReader tab is optional.</li>
          <li>On an article, choose <strong>Save &amp; play on this page</strong>. The saved document is in your library, and the player stays with the page. For saving alone, use <strong>Save</strong>.</li>
        </ol>
        <p><strong>Self-hosting?</strong> The instance admin needs to enable <strong>Open OAuth client registration</strong> in Settings → Admin → Features for new connections.</p>
        <p>The extension reads the active tab when you open the capture popup or use its selection menu. It sends the content to OpenReader only when you save. Revoke access in <strong>Settings → Connected apps</strong>.</p>
        <div className="lu-actions">
          <a href="/app" className="lu-btn lu-btn-solid lu-btn-sm">Open app</a>
          <Link href="/privacy" className="lu-btn lu-btn-glass lu-btn-sm">Privacy &amp; data</Link>
        </div>
      </section>
    </main>
  );
}
