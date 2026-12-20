import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PLAYBACK_EQ, normalizePlaybackEq, tryPrepareFragmentEq, tryPrepareProgressiveEq } from '@/lib/client/tts/playback-eq';

class FixtureAudio extends EventTarget {
  static created: FixtureAudio[] = [];
  static requireCors = false;
  crossOrigin: string | null = null;
  src = '';
  currentTime = 0;
  readyState = 0;
  seeking = false;
  defaultPlaybackRate = 1;
  playbackRate = 1;
  volume = 1;
  muted = false;
  preservesPitch = true;
  constructor() { super(); FixtureAudio.created.push(this); }
  setAttribute = vi.fn();
  removeAttribute = vi.fn(() => { this.src = ''; });
  pause = vi.fn();
  load() {
    if (this.src && FixtureAudio.requireCors) {
      queueMicrotask(() => this.dispatchEvent(new Event('error')));
    } else {
      this.readyState = this.src ? 2 : 0;
    }
  }
}

function graph() {
  const filter = () => {
    const node = {
      frequency: { value: 0 },
      Q: { value: 0 },
      gain: { value: 0, setTargetAtTime: vi.fn() },
      connect: vi.fn((value: unknown) => value),
      disconnect: vi.fn(),
    };
    return node;
  };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const context = {
    state: 'running', currentTime: 1, destination: {},
    createBiquadFilter: vi.fn(filter),
    createGain: vi.fn(filter),
    createMediaElementSource: vi.fn(() => source),
  };
  return { context, source };
}

describe('progressive playback EQ', () => {
  beforeEach(() => {
    FixtureAudio.created = [];
    FixtureAudio.requireCors = false;
    vi.stubGlobal('Audio', FixtureAudio);
  });
  afterEach(() => vi.unstubAllGlobals());

  function input(settings = { ...DEFAULT_PLAYBACK_EQ, enabled: true, highDb: -5 }) {
    const { context, source } = graph();
    const native = new FixtureAudio();
    native.src = 'untouched';
    native.defaultPlaybackRate = 1.5;
    native.playbackRate = 1.5;
    return {
      context, source, native,
      args: {
        context: context as unknown as AudioContext,
        native: native as unknown as HTMLAudioElement,
        settings, url: 'https://worker.example.test/audio', seconds: 4,
        signal: new AbortController().signal,
      },
    };
  }

  it('bounds stored gain and ignores invalid values', () => {
    expect(normalizePlaybackEq({ enabled: 'true', lowDb: -19, midDb: NaN, highDb: 20 }))
      .toEqual({ enabled: false, deess: false, lowDb: -9, midDb: 0, highDb: 9 });
  });

  it('does not create an element or graph if EQ is off', async () => {
    const { args, native, context } = input({ ...DEFAULT_PLAYBACK_EQ });
    expect(await tryPrepareProgressiveEq(args)).toBeNull();
    expect(FixtureAudio.created).toEqual([native]);
    expect(context.createMediaElementSource).not.toHaveBeenCalled();
    expect(native.src).toBe('untouched');
  });

  it.each([0, 4])('keeps native playback untouched if CORS loading fails at %ss', async seconds => {
    const { args, native, context } = input();
    FixtureAudio.requireCors = true;
    expect(await tryPrepareProgressiveEq({ ...args, seconds })).toBeNull();
    expect(context.createMediaElementSource).not.toHaveBeenCalled();
    expect(native.src).toBe('untouched');
    expect(native.pause).not.toHaveBeenCalled();
    expect(FixtureAudio.created.at(-1)?.crossOrigin).toBe('anonymous');
    expect(FixtureAudio.created.at(-1)?.src).toBe('');
  });

  it('keeps native fragments when the EQ context is already suspended', () => {
    const { args, native, context } = input();
    context.state = 'suspended';
    expect(tryPrepareFragmentEq({ ...args, needsReserve: true })).toEqual([]);
    expect(FixtureAudio.created).toEqual([native]);
    expect(context.createMediaElementSource).not.toHaveBeenCalled();
    expect(native.src).toBe('untouched');
  });

  it('keeps native progressive audio if the EQ context stops during preparation', async () => {
    const { args, native, context } = input();
    const preparing = tryPrepareProgressiveEq(args);
    context.state = 'suspended';
    expect(await preparing).toBeNull();
    expect(context.createMediaElementSource).not.toHaveBeenCalled();
    expect(FixtureAudio.created.at(-1)?.src).toBe('');
    expect(native.src).toBe('untouched');
    expect(native.pause).not.toHaveBeenCalled();
  });

  it('routes a positioned element, updates the filter smoothly and disposes only that element', async () => {
    const { args, native, context, source } = input();
    const routed = await tryPrepareProgressiveEq(args);
    expect(routed?.audio).toMatchObject({
      currentTime: 4, src: args.url, crossOrigin: 'anonymous',
      defaultPlaybackRate: 1.5, playbackRate: 1.5,
    });
    expect(context.createMediaElementSource).toHaveBeenCalledExactlyOnceWith(routed?.audio);
    const high = context.createBiquadFilter.mock.results.at(-1)!.value;
    expect(high.gain.value).toBe(-5);
    routed?.setEq(DEFAULT_PLAYBACK_EQ);
    expect(high.gain.setTargetAtTime).toHaveBeenCalledWith(0, 1, 0.012);
    routed?.dispose();
    routed?.dispose();
    expect(source.disconnect).toHaveBeenCalledTimes(1);
    expect(native.src).toBe('untouched');
  });
});
