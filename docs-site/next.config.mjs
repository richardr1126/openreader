import { createMDX } from 'fumadocs-mdx/next';

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  // The app above this folder has its own lockfile.
  turbopack: { root: import.meta.dirname },
  outputFileTracingRoot: import.meta.dirname,
  outputFileTracingIncludes: { '/**': ['./generated/**'] },
  async rewrites() {
    return [{ source: '/:path*.md', destination: '/llms.mdx/:path*.md' }];
  },
};

export default withMDX(config);
