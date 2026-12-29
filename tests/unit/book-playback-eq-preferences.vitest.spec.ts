import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { expect, test, vi } from 'vitest';
import { bookPlaybackEqOwner, useBookPlaybackEqPreferences, useReaderPlaybackEq } from '@/hooks/audio/useBookPlaybackEqPreferences';
import { DEFAULT_PLAYBACK_EQ, type PlaybackEqOverride, type PlaybackEqSettings } from '@/lib/shared/playback-eq-settings';

const auth = vi.hoisted(() => ({ accountId: 'guest' }));
vi.mock('@/hooks/useAuthSession', () => ({ useAuthSession: () => ({ data: { user: { id: auth.accountId } } }) }));

test('book EQ previews edits, coalesces saves, resets fields and rolls back refused writes', async () => {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.querySelector('#root') as unknown as HTMLElement);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const writes: PlaybackEqOverride[] = [];
  let refuse = false;
  let controls!: ReturnType<typeof useBookPlaybackEqPreferences>;
  function Probe() {
    const [saved, setSaved] = useState<PlaybackEqOverride>({ enabled: false, lowDb: 2 });
    controls = useBookPlaybackEqPreferences('book-a', saved, async value => {
      writes.push(value);
      if (writes.length === 1) await hold;
      if (refuse) throw new Error('Save failed');
      setSaved(value);
    });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {
      controls.update({ enabled: true });
      controls.update({ lowDb: 3 });
      controls.update({ lowDb: 4 });
      controls.update({ deess: false });
    });
    expect(controls.overrides).toEqual({ enabled: true, lowDb: 4, deess: false });
    expect(writes).toEqual([{ enabled: true, lowDb: 2 }]);
    await act(async () => { release(); await hold; });
    expect(writes).toEqual([{ enabled: true, lowDb: 2 }, { enabled: true, lowDb: 4, deess: false }]);
    await act(async () => controls.update({ lowDb: undefined }));
    expect(controls.overrides).toEqual({ enabled: true, deess: false });
    refuse = true;
    await act(async () => controls.reset());
    expect(controls.saveFailed).toBe(true);
    expect(controls.overrides).toEqual({ enabled: true, deess: false });
    refuse = false;
    await act(async () => controls.reset());
    expect(controls.overrides).toEqual({});
    expect(controls.saveFailed).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

test('the player inherits changed global fields and discards previews on book or account changes', async () => {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.querySelector('#root') as unknown as HTMLElement);
  let controls!: ReturnType<typeof useReaderPlaybackEq>;
  function Probe({ book, defaults }: { book: string; defaults: PlaybackEqSettings }) {
    controls = useReaderPlaybackEq(book, defaults);
    return null;
  }
  const global = { ...DEFAULT_PLAYBACK_EQ, enabled: true, lowDb: 2 };
  const later = { ...global, lowDb: 3, highDb: -1 };
  const render = (book: string, defaults = global) => act(async () => root.render(createElement(Probe, { book, defaults })));
  const preview = { owner: bookPlaybackEqOwner('guest', 'a'), overrides: { enabled: false, lowDb: 0 } };
  try {
    await render('a');
    await act(async () => controls.setBookPlaybackEqOverride(preview));
    expect(controls.playbackEq).toEqual({ ...global, enabled: false, lowDb: 0 });
    await render('a', later);
    expect(controls.playbackEq).toEqual({ ...later, enabled: false, lowDb: 0 });
    await render('b', later);
    expect(controls.playbackEq).toEqual(later);
    await render('a', later);
    expect(controls.playbackEq).toEqual(later);
    await act(async () => controls.setBookPlaybackEqOverride(preview));
    auth.accountId = 'signed-in';
    await render('a', later);
    expect(controls.playbackEq).toEqual(later);
    await act(async () => controls.setBookPlaybackEqOverride(preview));
    expect(controls.playbackEq).toEqual(later);
  } finally {
    auth.accountId = 'guest';
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

test('each pending preview and queued save stays with its book during navigation', async () => {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.querySelector('#root') as unknown as HTMLElement);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const writes: Array<[string, PlaybackEqOverride]> = [];
  let controls!: ReturnType<typeof useBookPlaybackEqPreferences>;
  function Probe({ owner }: { owner: string }) {
    const [stored, setStored] = useState<Record<string, PlaybackEqOverride>>({ a: { lowDb: 1 }, b: {} });
    controls = useBookPlaybackEqPreferences(owner, stored[owner]!, async value => {
      writes.push([owner, value]);
      if (owner === 'a') await hold;
      setStored(current => ({ ...current, [owner]: value }));
    });
    return null;
  }
  const render = (owner: string) => act(async () => root.render(createElement(Probe, { owner })));
  try {
    await render('a');
    await act(async () => controls.update({ lowDb: 4 }));
    await render('b');
    expect(controls.overrides).toEqual({});
    await act(async () => controls.update({ enabled: true }));
    await render('a');
    expect(controls.overrides).toEqual({ lowDb: 4 });
    // Distinct books do not block one another's saves.
    expect(writes).toEqual([['a', { lowDb: 4 }], ['b', { enabled: true }]]);
    await act(async () => { release(); await hold; });
    expect(writes).toEqual([['a', { lowDb: 4 }], ['b', { enabled: true }]]);
    await render('b');
    expect(controls.overrides).toEqual({ enabled: true });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

test('a reopened book supersedes queued edits from an earlier reader mount', async () => {
  const { window, document } = parseHTML('<html><body><div id="first"></div><div id="second"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const first = createRoot(document.querySelector('#first') as unknown as HTMLElement);
  const second = createRoot(document.querySelector('#second') as unknown as HTMLElement);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const writes: number[] = [];
  let stored: PlaybackEqOverride = {};
  let controls!: ReturnType<typeof useBookPlaybackEqPreferences>;
  const persist = async (value: PlaybackEqOverride) => {
    writes.push(value.lowDb!);
    if (writes.length === 1) await hold;
    stored = value;
  };
  function Probe() {
    controls = useBookPlaybackEqPreferences('book-remounted', stored, persist);
    return null;
  }
  try {
    await act(async () => first.render(createElement(Probe)));
    await act(async () => { controls.update({ lowDb: 1 }); controls.update({ lowDb: 2 }); });
    expect(writes).toEqual([1]);
    expect(controls.overrides).toEqual({ lowDb: 2 });
    await act(async () => first.unmount());
    await act(async () => second.render(createElement(Probe)));
    expect(controls.overrides).toEqual({ lowDb: 2 });
    await act(async () => controls.update({ lowDb: 3 }));
    expect(controls.overrides).toEqual({ lowDb: 3 });
    expect(writes).toEqual([1]);
    await act(async () => { release(); await hold; });
    expect(writes).toEqual([1, 3]);
    expect(stored).toEqual({ lowDb: 3 });
    expect(controls.overrides).toEqual({ lowDb: 3 });
  } finally {
    await act(async () => second.unmount());
    vi.unstubAllGlobals();
  }
});

test('a refused obsolete write does not prevent the reopened book from saving its latest edit', async () => {
  const { window, document } = parseHTML('<html><body><div id="first"></div><div id="second"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const first = createRoot(document.querySelector('#first') as unknown as HTMLElement);
  const second = createRoot(document.querySelector('#second') as unknown as HTMLElement);
  let reject!: (error: Error) => void;
  const hold = new Promise<void>((_, fail) => { reject = fail; });
  let stored: PlaybackEqOverride = {};
  const writes: number[] = [];
  let controls!: ReturnType<typeof useBookPlaybackEqPreferences>;
  const persist = async (value: PlaybackEqOverride) => {
    writes.push(value.lowDb!);
    if (writes.length === 1) await hold;
    stored = value;
  };
  function Probe() { controls = useBookPlaybackEqPreferences('book-remount-failure', stored, persist); return null; }
  try {
    await act(async () => first.render(createElement(Probe)));
    await act(async () => controls.update({ lowDb: 1 }));
    await act(async () => first.unmount());
    await act(async () => second.render(createElement(Probe)));
    await act(async () => controls.update({ lowDb: 2 }));
    await act(async () => reject(new Error('Obsolete write rejected')));
    expect(writes).toEqual([1, 2]);
    expect(controls.overrides).toEqual({ lowDb: 2 });
    expect(controls.saveFailed).toBe(false);
  } finally {
    await act(async () => second.unmount());
    vi.unstubAllGlobals();
  }
});
