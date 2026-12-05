import { RootProvider } from 'fumadocs-ui/provider/next';
import type { Metadata } from 'next';
import localFont from 'next/font/local';
import { siteUrl } from '@/lib/shared';
import './global.css';

const figtree = localFont({ src: './fonts/figtree.ttf', weight: '300 800', variable: '--font-figtree' });

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: { default: 'OpenReader Docs', template: '%s | OpenReader Docs' },
};

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" className={figtree.variable} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col font-sans">
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
