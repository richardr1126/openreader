type SignedPlaybackAudio = { audioUrl: string; expiresAt: number };

const RENEW_MARGIN_MS = 60_000;

/** Fragments outlive their initial credential; renew without replacing the session. */
export function createPlaybackAudioUrl(
  initial: SignedPlaybackAudio,
  renew: () => Promise<Partial<SignedPlaybackAudio> | null>,
) {
  let current = initial;
  let pending: Promise<string> | undefined;
  return async () => {
    if (current.expiresAt > Date.now() + RENEW_MARGIN_MS) return current.audioUrl;
    pending ??= (async () => {
      const next = await renew();
      if (next?.audioUrl && typeof next.expiresAt === 'number' && next.expiresAt > Date.now()) {
        current = { audioUrl: next.audioUrl, expiresAt: next.expiresAt };
      } else if (current.expiresAt <= Date.now()) {
        throw new Error('Could not renew narration audio access.');
      }
      return current.audioUrl;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}
