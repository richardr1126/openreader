import { createGetUrl } from 'fumadocs-core/source';

export const appName = 'OpenReader';
export const siteUrl = 'https://docs.openreader.richardr.dev';
export const repoUrl = 'https://github.com/richardr1126/openreader';

const getImageUrl = createGetUrl('/og');

export function getPageImageUrl(page: { slugs: string[] }) {
  const segments = [...page.slugs, 'image.png'];
  return { segments, url: getImageUrl(segments) };
}

export function getMarkdownUrl(page: { url: string }) {
  return page.url === '/' ? '/index.md' : `${page.url}.md`;
}
