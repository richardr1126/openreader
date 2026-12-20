import "./globals.css";
import { ReactNode } from "react";
import { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { ConsentAwareAnalytics } from "@/components/ConsentAwareAnalytics";
import { CookieConsentBanner } from "@/components/CookieConsentBanner";
import { getResolvedRuntimeConfig, publicRuntimeConfig } from "@/lib/server/runtime-config";
import { getSiteOrigin } from "@/lib/shared/urls";
import { LiquidGlassFilters } from "@openreader/ui";

const figtree = localFont({
  src: "./fonts/figtree.ttf",
  weight: "300 800",
  display: "swap",
  variable: "--font-display",
});

const themeInitScript = `
(() => {
  const themes = ['system', 'light', 'dark', 'ocean', 'forest', 'sunset', 'sea', 'mint', 'lavender', 'rose', 'sand', 'sky', 'slate'];
  const lightThemes = new Set(['light', 'lavender', 'rose', 'sand', 'sky', 'slate']);
  const root = document.documentElement;
  const stored = localStorage.getItem('theme');
  const selected = stored && themes.includes(stored) ? stored : 'system';
  const effective = selected === 'system'
    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : selected;
  root.classList.remove(...themes);
  root.classList.add(effective);
  root.style.colorScheme = lightThemes.has(effective) ? 'light' : 'dark';
  const corners = localStorage.getItem('corners');
  if (corners === 'sharp' || corners === 'round') root.setAttribute('data-corners', corners);
  if (localStorage.getItem('sidebar') === 'docked') root.setAttribute('data-sidebar', 'docked');
  if (localStorage.getItem('header') === 'docked') root.setAttribute('data-header', 'docked');
  if (localStorage.getItem('player') === 'docked') root.setAttribute('data-player', 'docked');
  const glass = localStorage.getItem('glass');
  const glassLevel = glass === 'off' ? 0 : Number(glass || 50);
  if (glassLevel === 0) root.setAttribute('data-glass', 'off');
  else if (glassLevel > 0 && glassLevel <= 100 && glassLevel !== 50) root.style.setProperty('--liquid', String(glassLevel / 100));
  // Whether focus is moving by Tab, for panes that ring only then (styles.css).
  addEventListener('keydown', (event) => { if (event.key === 'Tab') root.setAttribute('data-tabbing', ''); }, true);
  addEventListener('pointerdown', () => root.removeAttribute('data-tabbing'), true);
})();
`;

export const viewport: Viewport = {
  viewportFit: "cover",
};


export const metadata: Metadata = {
  title: {
    default: "OpenReader",
    template: "%s | OpenReader",
  },
  manifest: "/manifest.json",
  metadataBase: new URL(getSiteOrigin()),
  verification: {
    google: "MJXyTudn1kgQF8EtGD-tsnAWev7Iawso9hEvqeGHB3U",
  },
};

function jsonEmbedSafe(value: unknown): string {
  // Prevent `</script>` and U+2028/U+2029 from breaking the inline script.
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const runtimeConfig = await getResolvedRuntimeConfig();
  const runtimeConfigWithAppVersion = {
    ...publicRuntimeConfig(runtimeConfig),
    appVersion: process.env.OPENREADER_APP_VERSION ?? "0.0.0",
  };
  const runtimeConfigInit = `window.__RUNTIME_CONFIG__=${jsonEmbedSafe(runtimeConfigWithAppVersion)};`;

  return (
    <html lang="en" className={figtree.variable} suppressHydrationWarning>
      <head>
        <meta name="color-scheme" content="light dark" />
        <script dangerouslySetInnerHTML={{ __html: runtimeConfigInit }} />
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="antialiased p-safe">
        {children}
        <LiquidGlassFilters />
        {/* Desktop is a local app with no hosted analytics to consent to. */}
        {runtimeConfig.installProfile === 'server' ? (
          <>
            <CookieConsentBanner />
            <ConsentAwareAnalytics />
          </>
        ) : null}
      </body>
    </html>
  );
}
