/**
 * The page's one playback element. Safari allows sound per element, and only
 * once a user gesture has loaded or played it, so the element is shared by every
 * reader the tab opens and the first gesture anywhere unlocks it. Playback that
 * starts later without a gesture, as a connected app's does, is then allowed.
 */
const elements = new WeakMap<Document, HTMLAudioElement>();
const reserves = new WeakMap<Document, HTMLAudioElement>();
const unlocked = new WeakSet<HTMLAudioElement>();

export function pageAudio(role: 'primary' | 'reserve' = 'primary'): HTMLAudioElement {
  const pool = role === 'reserve' ? reserves : elements;
  const existing = pool.get(document);
  if (existing) return existing;
  const audio = new Audio();
  audio.preload = 'auto';
  try {
    audio.setAttribute('playsinline', 'true');
  } catch {
    // Some media shims do not implement DOM attributes.
  }
  // Audible playback proves permission; muted playback needs none.
  audio.addEventListener('playing', () => { if (audio.volume > 0) unlocked.add(audio); });
  pool.set(document, audio);
  return audio;
}

/** Whether the browser lets this page start sound without a new gesture. */
export function isPageAudioUnlocked(): boolean {
  const audio = elements.get(document);
  return Boolean(audio && unlocked.has(audio));
}

const GESTURES = ['mousedown', 'pointerup', 'touchend', 'click', 'keydown'] as const;

/** Unlocks the page's audio on the first gesture in `target`, a page or a same-origin frame. */
export function unlockPageAudioOnGesture(target: Document): () => void {
  const listeners = new AbortController();
  const unlock = (event: Event) => {
    // Some of these, such as a scrolling touch or Escape, do not count as a gesture.
    if (!event.isTrusted || target.defaultView?.navigator.userActivation?.isActive === false) return;
    const audio = pageAudio();
    if (!unlocked.has(audio)) {
      // A load would reset media already attached; playing that unlocks it instead.
      if (audio.src) return;
      audio.load();
      unlocked.add(audio);
    }
    listeners.abort();
  };
  for (const type of GESTURES) target.addEventListener(type, unlock, { capture: true, passive: true, signal: listeners.signal });
  return () => listeners.abort();
}
