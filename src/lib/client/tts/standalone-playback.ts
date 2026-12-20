import { playNarrationAudio } from './playback-audio-sink';
import { positionPlaybackMedia } from './playback-control';
import { withPlaybackFragmentDeadline } from './playback-fragment-deadline';
import { FLAC_FRAGMENT_MIME, requireFlacSilenceAnchor } from './flac-playback';
import type { TtsPlaybackGrid } from './playback-grid';

export type NativeNarrationFormat = 'wav' | 'opus';
type StandaloneNarrationFormat = NativeNarrationFormat | 'flac';

const mime = {
  wav: 'audio/wav',
  opus: 'audio/ogg; codecs=opus',
  flac: FLAC_FRAGMENT_MIME,
} satisfies Record<StandaloneNarrationFormat, string>;

export function supportsNativeNarration(format: NativeNarrationFormat): boolean {
  return typeof Audio !== 'undefined' && Boolean(new Audio().canPlayType(mime[format]));
}

export function supportsStandaloneFlac(audio: HTMLAudioElement): boolean {
  return Boolean(audio.canPlayType(FLAC_FRAGMENT_MIME));
}

type Clip = { ordinal: number; startMs: number; durationMs: number; audioState?: string };
type Slot = {
  audio: HTMLAudioElement;
  clip?: Clip;
  controller?: AbortController;
  preparationSignal?: AbortSignal;
  url?: string;
  ready?: Promise<boolean>;
};

/** Keep exactly one active clip and one native-decoded clip ahead. Each clip
 * keeps its canonical start time. Element duration is never added to the
 * document clock (WebKit can report Opus padding differently while decoding). */
export function createNativeNarrationQueue(input: {
  audioUrl: string;
  getAudioUrl?: () => Promise<string>;
  elements: readonly [HTMLAudioElement, HTMLAudioElement];
  onActive: (audio: HTMLAudioElement, clip: Clip) => void;
  isPlaying: () => boolean;
  playbackStartIntent?: { current: number };
} & ({ format: NativeNarrationFormat } | { format: 'flac'; readGrid: () => TtsPlaybackGrid | null })) {
  if (input.elements[0] === input.elements[1]) throw new Error('Narration requires separate active and preload elements');
  const slots: [Slot, Slot] = input.elements.map(audio => ({ audio })) as [Slot, Slot];
  let active = 0;
  let disposed = false;
  let sequence = 0;

  function clear(slot: Slot) {
    slot.controller?.abort();
    slot.controller = undefined;
    slot.preparationSignal = undefined;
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
    if (slot.clip?.ordinal === clip.ordinal && slot.clip.audioState === clip.audioState
      && slot.ready && !slot.preparationSignal?.aborted) {
      slot.clip = clip;
      return slot.ready;
    }
    clear(slot);
    const controller = new AbortController();
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    slot.controller = controller;
    slot.preparationSignal = requestSignal;
    slot.clip = clip;
    const task = async (deadlineSignal: AbortSignal) => {
      const flacAnchor = input.format === 'flac' && clip.audioState === 'error'
        ? await requireFlacSilenceAnchor(input.readGrid, clip.ordinal, deadlineSignal)
        : undefined;
      const endpoint = new URL(await (input.getAudioUrl?.() ?? input.audioUrl), window.location.href);
      deadlineSignal.throwIfAborted();
      endpoint.searchParams.delete('fromOrdinal');
      endpoint.searchParams.set('fragmentOrdinal', String(clip.ordinal));
      if (flacAnchor !== undefined) endpoint.searchParams.set('flacAnchorOrdinal', String(flacAnchor));
      const res = await fetch(endpoint, { credentials: 'omit', cache: 'no-store', signal: deadlineSignal });
      if (!res.ok) throw new Error(`Narration segment is unavailable (${res.status})`);
      const blob = await res.blob();
      deadlineSignal.throwIfAborted();
      const type = input.format === 'flac' ? FLAC_FRAGMENT_MIME : blob.type || mime[input.format];
      const url = URL.createObjectURL(blob.type === type ? blob : blob.slice(0, blob.size, type));
      slot.url = url;
      slot.audio.src = url;
      slot.audio.load();
      return positionPlaybackMedia(slot.audio, 0, deadlineSignal);
    };
    const ready = withPlaybackFragmentDeadline(requestSignal, task).then((result) => {
      if (slot.controller === controller) {
        if (result && !requestSignal.aborted) slot.preparationSignal = undefined;
        else clear(slot);
      }
      return result;
    }).catch((error: unknown) => {
      const canceled = requestSignal.aborted && requestSignal.reason === error;
      if (slot.controller === controller) clear(slot);
      if (canceled) return false;
      throw error;
    });
    slot.ready = ready;
    return ready;
  }

  return {
    async position(audio: HTMLAudioElement, clip: Clip, offsetSec: number, signal: AbortSignal) {
      const turn = ++sequence;
      const index = slots.findIndex(slot => slot.audio === audio);
      if (index < 0) return false;
      const slot = slots[index]!;
      active = index;
      clear(slots[1 - active]!);
      const ready = prepare(slot, clip, signal);
      if (!await ready || signal.aborted || disposed || turn !== sequence) {
        if (turn === sequence && slot.ready === ready) clear(slot);
        return false;
      }
      try {
        const positioned = await withPlaybackFragmentDeadline(signal, deadlineSignal =>
          positionPlaybackMedia(audio, Math.min(Math.max(0, offsetSec), Math.max(0, clip.durationMs / 1000 - 0.001)), deadlineSignal));
        if (!positioned && turn === sequence && slot.ready === ready) clear(slot);
        return positioned;
      } catch (error) {
        if (turn === sequence && slot.ready === ready) clear(slot);
        if (signal.aborted && signal.reason === error) return false;
        throw error;
      }
    },
    preload(clip: Clip) {
      if (slots[active]?.clip?.ordinal === clip.ordinal) return;
      void prepare(slots[1 - active]!, clip).catch(() => { /* Retried if selected or needed for playback. */ });
    },
    async advance(clip: Clip) {
      if (disposed || !input.isPlaying()) return false;
      const turn = ++sequence;
      const intent = input.playbackStartIntent?.current;
      const isCurrent = () => turn === sequence && !disposed && input.isPlaying() && input.playbackStartIntent?.current === intent;
      const previous = slots[active]!;
      const next = slots[1 - active]!;
      if (!await prepare(next, clip) || !isCurrent()) return false;
      next.audio.defaultPlaybackRate = previous.audio.defaultPlaybackRate;
      next.audio.playbackRate = previous.audio.playbackRate;
      next.audio.volume = previous.audio.volume;
      next.audio.muted = previous.audio.muted;
      next.audio.preservesPitch = previous.audio.preservesPitch;
      active = 1 - active;
      input.onActive(next.audio, next.clip ?? clip);
      clear(previous);
      try {
        await playNarrationAudio(next.audio, isCurrent);
      } catch (error) {
        if (isCurrent()) throw error;
      }
      // A newer Play can already own this element; never pause it from here.
      return isCurrent();
    },
    dispose() {
      disposed = true;
      ++sequence;
      slots.forEach(clear);
    },
  };
}
