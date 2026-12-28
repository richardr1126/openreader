import type { CSSProperties, ReactNode } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { getSiteOrigin } from '@/lib/shared/urls';
import {
  FEATURES,
  FORMATS,
  PROVIDERS,
  QUICK_START,
  STEPS,
  WIZARD_OF_OZ_DEMO,
  getLandingConfig,
} from './landing';
import { LINKS } from './links';
import { DownloadLink } from './DownloadLink';
import { FeatureVisual } from './FeatureVisual';
import { ReaderDemo } from './ReaderDemo';
import { Spotlight } from './Spotlight';
import { getReleaseFeed } from './release-feed';

const TITLE = 'OpenReader · Read-along text-to-speech for EPUB, PDF, and DOCX';
const DESCRIPTION =
  'Open-source, self-hostable document reader that turns EPUB, PDF, TXT, Markdown, and DOCX into multilingual read-along audio with word-by-word highlighting, your own voice, and audiobook export.';

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  keywords: [
    'OpenReader',
    'read along',
    'text to speech',
    'EPUB read aloud',
    'PDF read aloud',
    'word highlighting',
    'audiobook export',
    'self-hosted reader',
    'OpenAI compatible TTS',
    'Kokoro TTS',
  ],
  alternates: { canonical: '/' },
  openGraph: {
    type: 'website',
    locale: 'en_US',
    url: '/',
    siteName: 'OpenReader',
    title: 'OpenReader · Every word, lit as it’s spoken',
    description: DESCRIPTION,
  },
  twitter: {
    card: 'summary_large_image',
    title: 'OpenReader · Every word, lit as it’s spoken',
    description: DESCRIPTION,
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-video-preview': -1,
      'max-image-preview': 'large',
      'max-snippet': -1,
    },
  },
};

const HEADLINE = ['Every', 'word,', 'lit', 'as', 'it’s', 'spoken.'];
const LIT_WORD = 2;

/** A phrase that receives the reader's highlight as the heading scrolls into view. */
const Lit = ({ children }: { children: ReactNode }) => <mark className="lu-mark">{children}</mark>;

function structuredData(origin: string) {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${origin}/#website`,
        url: origin,
        name: 'OpenReader',
        description: DESCRIPTION,
      },
      {
        '@type': 'SoftwareApplication',
        name: 'OpenReader',
        url: origin,
        description: DESCRIPTION,
        applicationCategory: 'MultimediaApplication',
        operatingSystem: 'Web, macOS, Windows, Linux, Docker (amd64, arm64)',
        isAccessibleForFree: true,
        license: LINKS.license,
        sameAs: [LINKS.repo],
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        featureList: [
          'Read-along audio for EPUB, PDF, TXT, Markdown, and DOCX',
          'Word-by-word highlighting from forced alignment',
          'Multilingual narration',
          'Narration in your own recorded voice',
          'Audiobook export to m4b and mp3',
          'MCP server and REST API for connected apps',
          'Desktop app for macOS, Windows, and Linux',
          'Self-hosted with Docker',
        ],
      },
    ],
  };
}

export default async function LandingPage() {
  const [{ instanceBadge }, { browserExtensions }] = await Promise.all([getLandingConfig(), getReleaseFeed()]);
  const jsonLd = JSON.stringify(structuredData(getSiteOrigin())).replace(/</g, '\\u003c');

  return (
    <main id="main" className="lu-main">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />

      {/* ── Hero ─────────────────────────────────────────────────── */}
      <section className="lu-hero" aria-labelledby="lu-title">
        <div className="lu-wrap lu-hero-copy">
          <p className="lu-pill lu-glass lu-in" style={{ '--d': 0 } as CSSProperties}>
            <span className="lu-pill-dot" aria-hidden="true" />
            {instanceBadge}
          </p>
          <h1 id="lu-title" className="lu-title lu-in" style={{ '--d': 1 } as CSSProperties}>
            <span className="lu-sr">Every word, lit as it’s spoken.</span>
            {HEADLINE.map((word, i) => (
              <span key={i} aria-hidden="true">
                {i > 0 ? ' ' : null}
                <span
                  className={i === LIT_WORD ? 'lu-k lu-k-lit' : 'lu-k'}
                  style={{ '--i': i } as CSSProperties}
                >
                  {word}
                </span>
              </span>
            ))}
          </h1>
          <p className="lu-lede lu-in" style={{ '--d': 2 } as CSSProperties}>
            OpenReader turns EPUB, PDF, TXT, Markdown, and DOCX into synchronized read-along audio,
            highlighting every word on your original page as it&rsquo;s spoken. Multilingual, open source,
            self-hostable.
          </p>
          <div className="lu-actions lu-in" style={{ '--d': 3 } as CSSProperties}>
            <a href="/app" className="lu-btn lu-btn-solid">Open the reader</a>
            <DownloadLink className="lu-btn lu-btn-glass" />
          </div>
        </div>

        <div className="lu-wrap lu-stage-wrap lu-in" style={{ '--d': 4 } as CSSProperties}>
          <ul className="lu-floaters" aria-hidden="true">
            {FORMATS.map((f, i) => (
              <li key={f} className="lu-glass" style={{ '--i': i } as CSSProperties}>.{f.toLowerCase()}</li>
            ))}
          </ul>
          <ReaderDemo demo={WIZARD_OF_OZ_DEMO} />
        </div>
      </section>

      {/* ── Steps ────────────────────────────────────────────────── */}
      <section className="lu-section" aria-labelledby="lu-steps">
        <div className="lu-wrap">
          <header className="lu-head lu-reveal">
            <p className="lu-eyebrow">How it works</p>
            <h2 id="lu-steps">From file to <Lit>voice</Lit> in three steps.</h2>
          </header>
          <ol className="lu-steps">
            {STEPS.map((step, i) => (
              <li key={step.title} className="lu-glass lu-reveal" style={{ '--i': i } as CSSProperties}>
                <span className="lu-step-num" aria-hidden="true">{i + 1}</span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* ── Features ─────────────────────────────────────────────── */}
      <section className="lu-section" aria-labelledby="lu-features">
        <div className="lu-wrap">
          <header className="lu-head lu-reveal">
            <p className="lu-eyebrow">Under the hood</p>
            <h2 id="lu-features">Made for <Lit>deep reading.</Lit></h2>
          </header>
          <div className="lu-seq">
            <Spotlight className="lu-tiles">
              {FEATURES.map((f, i) => (
                <article
                  key={f.key}
                  className={`lu-tile lu-tile-${f.key} lu-glass lu-reveal`}
                  style={{ '--i': i } as CSSProperties}
                >
                  <FeatureVisual kind={f.key} />
                  <p className="lu-eyebrow">{f.kicker}</p>
                  <h3>{f.title}</h3>
                  <p>{f.body}</p>
                </article>
              ))}
            </Spotlight>
          </div>
        </div>
      </section>

      {/* ── Orbit ────────────────────────────────────────────────── */}
      <section className="lu-section" aria-labelledby="lu-orbit">
        <div className="lu-wrap lu-orbit-grid">
          <div className="lu-reveal">
            <p className="lu-eyebrow">Formats &amp; voices</p>
            <h2 id="lu-orbit">Five formats in. <Lit>Any voice</Lit> out.</h2>
            <p className="lu-lede">
              Read {FORMATS.join(', ')} natively. Narrate with hosted providers or a speech server you
              run yourself: {PROVIDERS.join(', ')}.
            </p>
          </div>
          <div className="lu-orbit-stage" aria-hidden="true">
            <div className="lu-orbit">
              <span className="lu-orb lu-glass">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/icon.svg" alt="" />
              </span>
              <ul className="lu-ring lu-ring-in" style={{ '--n': FORMATS.length } as CSSProperties}>
                {FORMATS.map((f, i) => (
                  <li key={f} style={{ '--i': i } as CSSProperties}>
                    <span className="lu-glass">{f}</span>
                  </li>
                ))}
              </ul>
              <ul className="lu-ring lu-ring-out" style={{ '--n': PROVIDERS.length } as CSSProperties}>
                {PROVIDERS.map((p, i) => (
                  <li key={p} style={{ '--i': i } as CSSProperties}>
                    <span className="lu-glass">{p}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </section>

      {/* ── Platforms ────────────────────────────────────────────── */}
      <section className="lu-section" aria-labelledby="lu-platforms">
        <div className="lu-wrap">
          <header className="lu-head lu-reveal">
            <p className="lu-eyebrow">Every platform</p>
            <h2 id="lu-platforms">Read it <Lit>anywhere.</Lit></h2>
          </header>
          <div className={browserExtensions.length > 0 ? 'lu-platforms' : 'lu-platforms lu-platforms-3'}>
            <article className="lu-platform lu-glass lu-reveal" style={{ '--i': 0 } as CSSProperties}>
              <div className="lu-viz" aria-hidden="true">
                <span className="lu-mini-win">
                  <span className="lu-desk-bar"><i /><i /><i /></span>
                  <span className="lu-desk-side">
                    {['70%', '52%', '64%'].map((w, i) => <span key={i} style={{ '--w': w } as CSSProperties} />)}
                  </span>
                  <span className="lu-desk-page">
                    {['92%', '78%', '88%', '60%'].map((w, i) => (
                      <span key={i} className="lu-mini-line" style={{ '--w': w, '--i': i } as CSSProperties} />
                    ))}
                  </span>
                </span>
              </div>
              <p className="lu-eyebrow">macOS · Windows · Linux</p>
              <h3>Desktop app</h3>
              <p>The whole reader, local voices included, with your library kept on your computer.</p>
              <div className="lu-actions">
                <Link href="/download#platforms" className="lu-btn lu-btn-solid lu-btn-sm">Desktop downloads</Link>
                <Link href="/desktop-privacy" className="lu-btn lu-btn-glass lu-btn-sm">Privacy</Link>
              </div>
            </article>

            <article className="lu-platform lu-glass lu-reveal" style={{ '--i': 1 } as CSSProperties}>
              <div className="lu-viz" aria-hidden="true">
                <span className="lu-mini-phone">
                  {['82%', '64%', '90%', '48%'].map((w, i) => (
                    <span key={i} className="lu-mini-line" style={{ '--w': w, '--i': i } as CSSProperties} />
                  ))}
                </span>
              </div>
              <p className="lu-eyebrow">iPhone · iPad · Mac</p>
              <h3>Apple devices</h3>
              <p>Native Swift app with on-device voices and voice cloning. No account required.</p>
              <div className="lu-actions">
                <a href={LINKS.appStore} target="_blank" rel="noopener noreferrer" className="lu-btn lu-btn-solid lu-btn-sm">
                  Get on the App Store
                </a>
                <a href={LINKS.testflight} target="_blank" rel="noopener noreferrer" className="lu-btn lu-btn-glass lu-btn-sm">TestFlight beta</a>
                <Link href="/ios-privacy" className="lu-btn lu-btn-glass lu-btn-sm">Privacy</Link>
              </div>
            </article>

            {browserExtensions.length > 0 && (
              <article className="lu-platform lu-glass lu-reveal" style={{ '--i': 2 } as CSSProperties}>
                <div className="lu-viz" aria-hidden="true">
                  <span className="lu-mini-browser">
                    <span className="lu-desk-bar"><i /><i /><i /></span>
                    <span className="lu-desk-page">
                      {['88%', '72%', '94%', '58%'].map((w, i) => (
                        <span key={i} className="lu-mini-line" style={{ '--w': w, '--i': i } as CSSProperties} />
                      ))}
                    </span>
                  </span>
                </div>
                <p className="lu-eyebrow">Browser extension <span className="lu-beta">Beta</span></p>
                <h3>On any article</h3>
                <p>Save an article to your library and follow the words on the page itself.</p>
                <div className="lu-actions">
                  <Link href="/extension" className="lu-btn lu-btn-solid lu-btn-sm">Get the browser extension</Link>
                </div>
              </article>
            )}

            <article className="lu-platform lu-glass lu-reveal" style={{ '--i': 3 } as CSSProperties}>
              <div className="lu-viz lu-mini-term" aria-label="Quick start commands">
                <pre>
                  <code>
                    {QUICK_START.filter((line) => line.kind === 'command').map((line, i) => (
                      <span key={i} className="lu-term-line" style={{ '--i': i } as CSSProperties}>
                        <b aria-hidden="true">$ </b>
                        {line.text}
                        {'\n'}
                      </span>
                    ))}
                  </code>
                </pre>
              </div>
              <p className="lu-eyebrow">Docker · Open source, MIT</p>
              <h3>Host it yourself</h3>
              <p>For you or your team, with Docker, object storage and your own TTS providers.</p>
              <div className="lu-actions">
                <a href={LINKS.deploy} target="_blank" rel="noopener noreferrer" className="lu-btn lu-btn-solid lu-btn-sm">
                  Deployment guides
                </a>
                <a href={LINKS.readme} target="_blank" rel="noopener noreferrer" className="lu-btn lu-btn-glass lu-btn-sm">
                  Repository
                </a>
              </div>
            </article>
          </div>
        </div>
      </section>
    </main>
  );
}
