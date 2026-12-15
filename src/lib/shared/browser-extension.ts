export const extensionDownloads = {
  safari: { stem: 'OpenReader-Safari', suffix: '.dmg', label: 'Safari on Mac' },
  chrome: { stem: 'OpenReader-Chrome', suffix: '.zip', label: 'Chrome' },
  firefox: { stem: 'OpenReader-Firefox', suffix: '.xpi', label: 'Firefox' },
} as const;

export const extensionBrowsers = ['safari', 'chrome', 'firefox'] as const;
export type ExtensionBrowser = typeof extensionBrowsers[number];

export function supportedExtensionBrowser(userAgent: string, touchPoints: number): ExtensionBrowser | null {
  if (/Android|iPhone|iPad|iPod|Mobile/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1)) return null;
  if (/Chrome\//.test(userAgent) && !/Edg\/|OPR\//.test(userAgent)) return 'chrome';
  if (/Macintosh/.test(userAgent) && /Version\/[\d.]+.*Safari\//.test(userAgent)) return 'safari';
  if (/Firefox\//.test(userAgent)) return 'firefox';
  return null;
}
