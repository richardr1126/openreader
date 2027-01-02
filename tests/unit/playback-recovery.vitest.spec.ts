import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPlaybackRecovery, createTtsMediaRecovery } from '@/lib/client/tts/playback-recovery';

describe('same-session media recovery', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
  function fixture() {
    let current = true;
    let time = 20;
    const readyTarget = vi.fn<() => { ordinal: number; time: number } | null>(() => ({ ordinal: 12, time }));
    const reconnect = vi.fn();
    const onExhausted = vi.fn(() => { current = false; });
    const recovery = createPlaybackRecovery({
      isCurrent: () => current, currentTime: () => time, readyTarget, reconnect, onExhausted,
    });
    return { recovery, readyTarget, reconnect, onExhausted,
      setCurrent: (value: boolean) => { current = value; }, setTime: (value: number) => { time = value; } };
  }
  test('does nothing while the media clock advances', () => {
    const f = fixture();
    for (let i = 1; i <= 30; i++) { f.setTime(20 + i); vi.advanceTimersByTime(1_000); }
    expect(f.readyTarget).not.toHaveBeenCalled();
    expect(f.reconnect).not.toHaveBeenCalled();
  });
  test('waits for generated runway, then reconnects at the preserved cursor', () => {
    const f = fixture();
    f.readyTarget.mockReturnValue(null);
    vi.advanceTimersByTime(20_000);
    expect(f.reconnect).not.toHaveBeenCalled();
    f.readyTarget.mockReturnValue({ ordinal: 12, time: 20 });
    vi.advanceTimersByTime(1_000);
    expect(f.reconnect).toHaveBeenCalledExactlyOnceWith({ ordinal: 12, time: 20 });
  });
  test('bounds reconnects without progress and supports a deliberate later resume', () => {
    const f = fixture();
    vi.advanceTimersByTime(30_000);
    expect(f.reconnect).toHaveBeenCalledTimes(2);
    expect(f.onExhausted).toHaveBeenCalledTimes(1);
    f.setCurrent(true);
    vi.advanceTimersByTime(5_000);
    expect(f.reconnect).toHaveBeenCalledTimes(3);
  });
  test('settles a stall even when a fresh ready target never arrives', () => {
    const f = fixture();
    f.readyTarget.mockReturnValue(null);
    vi.advanceTimersByTime(59_000);
    expect(f.onExhausted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(f.onExhausted).toHaveBeenCalledTimes(1);
    expect(f.reconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(f.onExhausted).toHaveBeenCalledTimes(1);
  });
  test('pause and teardown prevent recovery; real progress resets its budget', () => {
    const f = fixture();
    vi.advanceTimersByTime(5_000);
    f.setTime(22);
    vi.advanceTimersByTime(1_000);
    vi.advanceTimersByTime(5_000);
    expect(f.reconnect).toHaveBeenCalledTimes(2);
    expect(f.onExhausted).not.toHaveBeenCalled();
    f.setCurrent(false);
    vi.advanceTimersByTime(30_000);
    expect(f.reconnect).toHaveBeenCalledTimes(2);
    f.recovery.stop();
    f.setCurrent(true);
    vi.advanceTimersByTime(30_000);
    f.recovery.check();
    expect(f.reconnect).toHaveBeenCalledTimes(2);
  });

  test('retired FLAC playback stalls a fraction of a millisecond before the unavailable next slot', () => {
    const onTerminalFailure = vi.fn();
    const reposition = vi.fn(async () => true);
    const layout = { status: 'succeeded', stopReason: 'provider_retired', segments: [
      { ordinal: 0, startMs: 0, endMs: 2000, durationMs: 2000, generated: true, audioState: 'ready' },
      { ordinal: 1, startMs: 2000, endMs: 4000, durationMs: 2000, generated: false, audioState: 'pending' },
    ] } as unknown as import('@/lib/client/api/tts').TtsPlaybackSeekLayout;
    const recovery = createTtsMediaRecovery({
      audio: { currentTime: 88190 / 44100, playbackRate: 1 } as HTMLAudioElement,
      sessionUrl: '/audio', isCurrent: () => true, getDocumentTime: () => 88190 / 44100,
      getOrdinal: () => 0, getLayout: () => layout, setStreamBase: vi.fn(), reposition,
      onBuffering: vi.fn(), onBlocked: vi.fn(), onExhausted: vi.fn(), onTerminalFailure,
    });
    recovery.check();
    expect(onTerminalFailure).toHaveBeenCalledTimes(1);
    expect(reposition).not.toHaveBeenCalled();
    recovery.stop();
  });

  test('stops immediately on terminal generation failure instead of retrying the media URL', () => {
    let failed = false;
    const reconnect = vi.fn();
    const onTerminalFailure = vi.fn();
    const recovery = createPlaybackRecovery({
      isCurrent: () => true,
      currentTime: () => 20,
      readyTarget: () => ({ ordinal: 12 }),
      hasTerminalFailure: () => failed,
      reconnect,
      onExhausted: vi.fn(),
      onTerminalFailure,
    });
    failed = true;
    recovery.check();
    expect(onTerminalFailure).toHaveBeenCalledTimes(1);
    expect(reconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(onTerminalFailure).toHaveBeenCalledTimes(1);
  });
});
