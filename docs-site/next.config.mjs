import { createMDX } from 'fumadocs-mdx/next';

const withMDX = createMDX();

const ARCHIVE = 'https://richardr1126.github.io/openreader';
const VERSION = 'v\\d+\\.\\d+\\.\\d+';

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  // The app above this folder has its own lockfile.
  turbopack: { root: import.meta.dirname },
  outputFileTracingRoot: import.meta.dirname,
  outputFileTracingIncludes: { '/**': ['./generated/**'] },
  async redirects() {
    return [
      // The previous site's unreleased docs and search page.
      { source: '/next', destination: '/', permanent: true },
      { source: '/next/:path+', destination: '/:path+', permanent: true },
      { source: '/search', destination: '/', permanent: true },
    ];
  },
  async rewrites() {
    return [
      { source: '/:path*.md', destination: '/llms.mdx/:path*.md' },
      // Older versions: the previous site's last build, frozen on GitHub Pages.
      // Its pages link to root-relative assets. Pages answer at the folder URL, so
      // the destination keeps the trailing slash that GitHub Pages would redirect to.
      { source: `/:version(${VERSION})/:file(.*\\.[a-z0-9]+)`, destination: `${ARCHIVE}/:version/:file` },
      { source: `/:version(${VERSION})`, destination: `${ARCHIVE}/:version/` },
      { source: `/:version(${VERSION})/:path+`, destination: `${ARCHIVE}/:version/:path+/` },
      { source: '/assets/:path+', destination: `${ARCHIVE}/assets/:path+` },
    ];
  },
};

export default withMDX(config);
