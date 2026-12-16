import { positionPlaybackMedia } from './playback-control';

export type NativeNarrationFormat = 'wav' | 'opus';

const mime = {
  wav: 'audio/wav',
  opus: 'audio/ogg; codecs=opus',
} satisfies Record<NativeNarrationFormat, string>;

export function supportsNativeNarration(format: NativeNarrationFormat): boolean {
  return typeof Audio !== 'undefined' && Boolean(new Audio().canPlayType(mime[format]));
}

type Clip = { ordinal: number; startMs: number; durationMs: number };
type Slot = { audio: HTMLAudioElement; clip?: Clip; controller?: AbortController; url?: string; ready?: Promise<boolean> };

/** Keep exactly one active clip and one native-decoded clip ahead. Each clip
 * keeps its canonical start time. Element duration is never added to the
 * document clock (WebKit can report Opus padding differently while decoding). */
export function createNativeNarrationQueue(input: {
  format: NativeNarrationFormat;
  audioUrl: string;
  elements: readonly [HTMLAudioElement, HTMLAudioElement];
  onActive: (audio: HTMLAudioElement, clip: Clip) => void;
  isPlaying: () => boolean;
}) {
  if (input.elements[0] === input.elements[1]) throw new Error('Narration requires separate active and preload elements');
  const slots: [Slot, Slot] = input.elements.map(audio => ({ audio })) as [Slot, Slot];
  let active = 0;
  let disposed = false;
  let sequence = 0;

  function clear(slot: Slot) {
    slot.controller?.abort();
    slot.controller = undefined;
    slot.clip = undefined;
    slot.ready = undefined;
    if (!slot.url) return;
    const { audio, url } = slot;
    slot.url = undefined;
    if (audio.src === url) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    URL.revokeObjectURL(url);
  }

  function prepare(slot: Slot, clip: Clip, signal?: AbortSignal): Promise<boolean> {
    if (disposed || signal?.aborted) return Promise.resolve(false);
    if (slot.clip?.ordinal === clip.ordinal && slot.ready && !slot.controller?.signal.aborted) {
      slot.clip = clip;
      return slot.ready;
    }
    clear(slot);
    const controller = new AbortController();
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    slot.controller = controller;
    slot.clip = clip;
    const task = async () => {
      const endpoint = new URL(input.audioUrl, window.location.href);
      endpoint.searchParams.delete('fromOrdinal');
      endpoint.searchParams.set('fragmentOrdinal', String(clip.ordinal));
      const res = await fetch(endpoint, { credentials: 'omit', cache: 'no-store', signal: requestSignal });
      if (!res.ok) throw new Error(`Narration segment is unavailable (${res.status})`);
      const blob = await res.blob();
      requestSignal.throwIfAborted();
      const url = URL.createObjectURL(blob.type ? blob : new Blob([blob], { type: mime[input.format] }));
      slot.url = url;
      slot.audio.src = url;
      slot.audio.load();
      return positionPlaybackMedia(slot.audio, 0, requestSignal);
    };
    const ready = task().catch((error: unknown) => {
      if (slot.controller === controller) clear(slot);
      if (requestSignal.aborted && error instanceof DOMException && error.name === 'AbortError') return false;
      throw error;
    });
    slot.ready = ready;
    return ready;
  }

  return {
    async position(audio: HTMLAudioElement, clip: Clip, offsetSec: number, signal: AbortSignal) {
      ++sequence;
      const index = slots.findIndex(slot => slot.audio === audio);
      if (index < 0) return false;
      const slot = slots[index]!;
      active = index;
      clear(slots[1 - active]!);
      if (!await prepare(slot, clip, signal) || signal.aborted || disposed) return false;
      return positionPlaybackMedia(audio, Math.min(Math.max(0, offsetSec), Math.max(0, clip.durationMs / 1000 - 0.001)), signal);
    },
    preload(clip: Clip) {
      if (slots[active]?.clip?.ordinal === clip.ordinal) return;
      void prepare(slots[1 - active]!, clip).catch(() => { /* Retried if selected or needed for playback. */ });
    },
    async advance(clip: Clip) {
      if (disposed || !input.isPlaying()) return false;
      const turn = ++sequence;
      const previous = slots[active]!;
      const next = slots[1 - active]!;
      if (!await prepare(next, clip) || disposed || turn !== sequence || !input.isPlaying()) return false;
      next.audio.defaultPlaybackRate = previous.audio.defaultPlaybackRate;
      next.audio.playbackRate = previous.audio.playbackRate;
      next.audio.volume = previous.audio.volume;
      next.audio.muted = previous.audio.muted;
      next.audio.preservesPitch = previous.audio.preservesPitch;
      active = 1 - active;
      input.onActive(next.audio, next.clip ?? clip);
      clear(previous);
      await next.audio.play();
      if (turn !== sequence || disposed || !input.isPlaying()) {
        if (turn === sequence) next.audio.pause();
        return false;
      }
      return true;
    },
    dispose() {
      disposed = true;
      ++sequence;
      slots.forEach(clear);
    },
  };
}
