import { trackNarrationAudioContext } from './playback-audio-sink';
import { positionPlaybackMedia } from './playback-control';

import { normalizePlaybackEq, type PlaybackEqSettings } from '@/lib/shared/playback-eq-settings';
export { DEFAULT_PLAYBACK_EQ, normalizePlaybackEq, PLAYBACK_EQ_GAIN_LIMIT_DB, type PlaybackEqSettings } from '@/lib/shared/playback-eq-settings';

const deesserModules = new WeakMap<AudioContext, Promise<void>>();

function loadDeesser(context: AudioContext) {
  let pending = deesserModules.get(context);
  if (!pending) {
    pending = context.audioWorklet.addModule('/audio/narration-deesser.js');
    deesserModules.set(context, pending);
    void pending.catch(() => { deesserModules.delete(context); });
  }
  return pending;
}

export type RoutedPlaybackAudio = {
  audio: HTMLAudioElement;
  setEq: (settings: PlaybackEqSettings) => void;
  dispose: () => void;
};

function separateNarrationElement(native: HTMLAudioElement) {
  const audio = new Audio();
  audio.preload = 'auto';
  audio.setAttribute('playsinline', 'true');
  audio.defaultPlaybackRate = native.defaultPlaybackRate;
  audio.playbackRate = native.playbackRate;
  audio.preservesPitch = native.preservesPitch;
  audio.volume = native.volume;
  audio.muted = native.muted;
  return audio;
}

function releaseAudio(audio: HTMLAudioElement) {
  try {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  } catch { /* A rejected, partially constructed element is still discarded. */ }
}

function routeEq(context: AudioContext, audio: HTMLAudioElement, settings: PlaybackEqSettings): RoutedPlaybackAudio {
  const low = context.createBiquadFilter();
  const mid = context.createBiquadFilter();
  const high = context.createBiquadFilter();
  const trim = context.createGain();
  const filters = [low, mid, high];
  low.type = 'lowshelf';
  low.frequency.value = 200;
  mid.type = 'peaking';
  mid.frequency.value = 1200;
  mid.Q.value = 0.7;
  high.type = 'highshelf';
  high.frequency.value = 5000;
  let source: MediaElementAudioSourceNode | undefined;
  let deesser: AudioWorkletNode | undefined;
  let loadingDeesser = false;
  let wantsDeess = false;
  let disposed = false;
  let untrack: (() => void) | undefined;
  const setDeess = (next: PlaybackEqSettings) => {
    wantsDeess = next.enabled && next.deess;
    if (deesser) {
      deesser.parameters.get('amount')?.setTargetAtTime(wantsDeess ? 1 : 0, context.currentTime, 0.012);
      return;
    }
    if (!wantsDeess || loadingDeesser || !context.audioWorklet || typeof AudioWorkletNode === 'undefined') return;
    loadingDeesser = true;
    void loadDeesser(context).then(() => {
      if (disposed || !wantsDeess || !source) return;
      const effect = new AudioWorkletNode(context, 'openreader-narration-deesser', {
        parameterData: { amount: 1 },
      });
      effect.addEventListener('processorerror', () => {
        if (disposed || deesser !== effect || !source) return;
        // Keep the normal EQ (and audible playback) if the optional DSP fails.
        source.connect(low);
        source.disconnect(effect);
        effect.disconnect();
        deesser = undefined;
      }, { once: true });
      effect.connect(low);
      source.connect(effect);
      source.disconnect(low);
      deesser = effect;
    }).catch(() => { /* The dry EQ route remains connected. */ }).finally(() => { loadingDeesser = false; });
  };
  const update = (next: PlaybackEqSettings, initial: boolean) => {
    const v = normalizePlaybackEq(next);
    const db = v.enabled ? [v.lowDb, v.midDb, v.highDb] : [0, 0, 0];
    // Leave headroom for boosts, including where adjacent bands overlap.
    const headroom = db.reduce((positive, value) => positive + Math.max(0, value), 0);
    const set = (param: AudioParam, value: number) => {
      if (initial) param.value = value;
      else param.setTargetAtTime(value, context.currentTime, 0.012);
    };
    db.forEach((value, i) => set(filters[i]!.gain, value));
    set(trim.gain, 10 ** (-headroom / 20));
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    untrack?.();
    source?.disconnect();
    deesser?.port.postMessage('dispose');
    deesser?.disconnect();
    filters.forEach(filter => filter.disconnect());
    trim.disconnect();
    releaseAudio(audio);
  };
  try {
    update(settings, true);
    low.connect(mid).connect(high).connect(trim).connect(context.destination);
    source = context.createMediaElementSource(audio);
    source.connect(low);
    untrack = trackNarrationAudioContext(audio, context);
    setDeess(settings);
    return {
      audio,
      setEq(next) {
        if (disposed) return;
        update(next, false);
        setDeess(next);
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/**
 * Prepare a separate element, never a shared/native reader element.
 * Attaching a MediaElementAudioSourceNode is irreversible for that element.
 * The caller can use native playback when this returns null, including for a
 * suspended context, old workers, and proxies that remove CORS headers.
 */
export async function tryPrepareProgressiveEq(input: {
  context: AudioContext | null;
  native: HTMLAudioElement;
  settings: PlaybackEqSettings;
  url: string;
  seconds: number;
  signal: AbortSignal;
  waitMs?: number;
}): Promise<RoutedPlaybackAudio | null> {
  const { context, native, settings, url, seconds, signal, waitMs = 2500 } = input;
  if (!settings.enabled || !context || context.state !== 'running' || signal.aborted) return null;
  let audio: HTMLAudioElement | undefined;
  try {
    audio = separateNarrationElement(native);
    audio.crossOrigin = 'anonymous';
    audio.src = url;
    audio.load();
    // CORS must have worked before routing this element into Web Audio.
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(waitMs)]);
    if (await positionPlaybackMedia(audio, seconds, deadline) && context.state === 'running') {
      return routeEq(context, audio, settings);
    }
  } catch { /* Fall back to the separate, untouched native element. */ }
  if (audio) releaseAudio(audio);
  return null;
}

/** WAV, Opus and FLAC use app-owned blob URLs already, not remote media URLs. */
export function tryPrepareFragmentEq(input: {
  context: AudioContext | null;
  native: HTMLAudioElement;
  settings: PlaybackEqSettings;
  needsReserve: boolean;
}): RoutedPlaybackAudio[] {
  const { context, native, settings, needsReserve } = input;
  if (!settings.enabled || !context || context.state !== 'running') return [];
  const routed: RoutedPlaybackAudio[] = [];
  try {
    for (let i = 0; i < (needsReserve ? 2 : 1); i++) {
      routed.push(routeEq(context, separateNarrationElement(native), settings));
    }
    return routed;
  } catch {
    routed.forEach(media => media.dispose());
    return [];
  }
}
