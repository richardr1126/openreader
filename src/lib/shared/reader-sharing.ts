/**
 * The user's default for showing books to connected apps. `ask` is the start:
 * nothing is shared until the user answers the first app that asks, and the
 * answer becomes `share` or `private`.
 */
export const READER_SHARING_DEFAULTS = ['ask', 'share', 'private'] as const;
export type ReaderSharingDefault = (typeof READER_SHARING_DEFAULTS)[number];

export function isReaderSharingDefault(value: unknown): value is ReaderSharingDefault {
  return READER_SHARING_DEFAULTS.includes(value as ReaderSharingDefault);
}

/** A book's own choice wins; a book the user never set follows the default. */
export function sharesWithApps(override: boolean | undefined, fallback: ReaderSharingDefault): boolean {
  return override ?? fallback === 'share';
}
