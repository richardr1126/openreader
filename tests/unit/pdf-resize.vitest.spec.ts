import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { expect, test, vi } from 'vitest';
import { usePDFResize } from '@/hooks/pdf/usePDFResize';

test('initial PDF dimensions match the observer content box without a delayed scale change', async () => {
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('getComputedStyle', () => ({ paddingLeft: '24px', paddingRight: '24px', paddingTop: '8px', paddingBottom: '8px' }));
  let notify: ResizeObserverCallback = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { notify = callback; }
    observe() {}
    disconnect = disconnect;
  });
  Object.defineProperties(window.HTMLElement.prototype, {
    clientWidth: { configurable: true, get: () => 1000 },
    clientHeight: { configurable: true, get: () => 700 },
  });
  let size = { width: 0, height: 0 };
  function Reader() {
    const ref = useRef<HTMLDivElement>(null);
    const result = usePDFResize(ref);
    size = { width: result.containerWidth, height: result.containerHeight };
    return createElement('div', { ref });
  }
  const root = createRoot(document.getElementById('root')!);
  vi.useFakeTimers();
  try {
    await act(async () => root.render(createElement(Reader)));
    expect(size).toEqual({ width: 952, height: 684 });
    await act(async () => {
      notify([{ contentRect: { width: 952, height: 684 } } as ResizeObserverEntry], {} as ResizeObserver);
      vi.advanceTimersByTime(150);
    });
    expect(size).toEqual({ width: 952, height: 684 });
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
  expect(disconnect).toHaveBeenCalledOnce();
});
