import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { isPageAudioUnlocked, pageAudio, unlockPageAudioOnGesture } from '@/lib/client/tts/page-audio';

const load = vi.fn();
class TestAudio extends EventTarget {
  src = '';
  volume = 1;
  load = load;
  setAttribute() {}
}
let activation = { isActive: true };
function page() {
  const { document, window } = parseHTML('<html><body></body></html>');
  Object.defineProperty(window, 'navigator', { configurable: true, value: { userActivation: activation } });
  return document as unknown as Document;
}
function gesture(target: Document, trusted = true) {
  const event = new window.Event('click', { bubbles: true });
  Object.defineProperty(event, 'isTrusted', { value: trusted });
  target.dispatchEvent(event);
}

beforeEach(() => {
  load.mockClear();
  activation = { isActive: true };
  vi.stubGlobal('Audio', TestAudio);
  vi.stubGlobal('document', page());
  vi.stubGlobal('window', document.defaultView);
});
afterEach(() => vi.unstubAllGlobals());

test('the first real gesture loads the shared element once and unlocks it', () => {
  unlockPageAudioOnGesture(document);
  gesture(document, false);
  expect(isPageAudioUnlocked()).toBe(false);
  gesture(document);
  gesture(document);
  expect(load).toHaveBeenCalledTimes(1);
  expect(isPageAudioUnlocked()).toBe(true);
});

test('a gesture inside an EPUB section unlocks the page', () => {
  const section = page();
  unlockPageAudioOnGesture(section);
  gesture(section);
  expect(isPageAudioUnlocked()).toBe(true);
});

test('media already attached is never reloaded, and unlocks once it is heard', () => {
  unlockPageAudioOnGesture(document);
  const audio = pageAudio();
  audio.src = 'http://localhost/audio';
  gesture(document);
  expect(load).not.toHaveBeenCalled();
  expect(isPageAudioUnlocked()).toBe(false);
  audio.volume = 0;
  audio.dispatchEvent(new Event('playing'));
  expect(isPageAudioUnlocked()).toBe(false);
  audio.volume = 1;
  audio.dispatchEvent(new Event('playing'));
  expect(isPageAudioUnlocked()).toBe(true);
});
