export function tryGetOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/** Origins sign-in accepts: BASE_URL plus AUTH_TRUSTED_ORIGINS (e.g. localhost and a LAN IP). */
export function trustedOriginsFromEnv(env: Record<string, string | undefined>): string[] {
  const origins = new Set<string>();
  const baseOrigin = tryGetOrigin(env.BASE_URL);
  if (baseOrigin) origins.add(baseOrigin);
  for (const candidate of (env.AUTH_TRUSTED_ORIGINS || '').split(',')) {
    const origin = tryGetOrigin(candidate.trim());
    if (origin) origins.add(origin);
  }
  return Array.from(origins);
}

const DEFAULT_SITE_ORIGIN = 'https://openreader.richardr.dev';

/** Canonical public origin for metadata, sitemaps, and structured data. */
export function getSiteOrigin(): string {
  return tryGetOrigin(process.env.BASE_URL) || DEFAULT_SITE_ORIGIN;
}
