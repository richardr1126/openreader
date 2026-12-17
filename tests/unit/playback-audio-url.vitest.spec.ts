import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPlaybackAudioUrl } from '@/lib/client/tts/playback-audio-url';

describe('signed playback fragment URL', () => {
  afterEach(() => vi.useRealTimers());

  it('reuses the current token, then refreshes once for concurrent fragment requests', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const renew = vi.fn(async () => ({ audioUrl: 'fresh', expiresAt: 1_800_000 }));
    const getAudioUrl = createPlaybackAudioUrl({ audioUrl: 'initial', expiresAt: 100_000 }, renew);
    await expect(getAudioUrl()).resolves.toBe('initial');
    expect(renew).not.toHaveBeenCalled();
    vi.setSystemTime(50_000);
    await expect(Promise.all([getAudioUrl(), getAudioUrl()])).resolves.toEqual(['fresh', 'fresh']);
    expect(renew).toHaveBeenCalledTimes(1);
    await expect(getAudioUrl()).resolves.toBe('fresh');
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it('keeps a still-valid token on a missed renewal and retries after expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const renew = vi.fn<() => Promise<{ audioUrl: string; expiresAt: number } | null>>()
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ audioUrl: 'fresh', expiresAt: 200_000 });
    const getAudioUrl = createPlaybackAudioUrl({ audioUrl: 'initial', expiresAt: 60_000 }, renew);
    await expect(getAudioUrl()).resolves.toBe('initial');
    vi.setSystemTime(60_001);
    await expect(getAudioUrl()).rejects.toThrow('renew narration audio access');
    await expect(getAudioUrl()).resolves.toBe('fresh');
    expect(renew).toHaveBeenCalledTimes(3);
  });
});
