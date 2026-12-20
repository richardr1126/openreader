'use client';

import { useEffect, type RefObject } from 'react';

/**
 * The scrollers (readers, the library views, Settings) whose content is under
 * the top bar or the player bar now. The bars are solid until something is under them, then glass (styles.css),
 * read from `data-under-top` and `data-under-bottom` on <html>.
 */
const under = { top: new Set<Element>(), bottom: new Set<Element>() };

function publish() {
  const root = document.documentElement;
  root.toggleAttribute('data-under-top', under.top.size > 0);
  root.toggleAttribute('data-under-bottom', under.bottom.size > 0);
}

function barEdge(selector: string, edge: 'top' | 'bottom'): number | null {
  const bar = document.querySelector(selector);
  return bar ? bar.getBoundingClientRect()[edge] : null;
}

/**
 * Reports whether a scroller that runs under the bars has content under them:
 * past the top bar's bottom edge, or below the player bar's top edge. A
 * scroller that starts below a bar, or whose content ends above it, has none.
 */
export function useRunsUnderBars(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const scroller = ref.current;
    if (!scroller) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = scroller.getBoundingClientRect();
      const style = getComputedStyle(scroller);
      const contentTop = box.top + parseFloat(style.paddingTop) - scroller.scrollTop;
      const contentBottom = box.top - scroller.scrollTop + scroller.scrollHeight - parseFloat(style.paddingBottom);
      const topBar = barEdge('[data-app-header] > [data-bar="top"]', 'bottom');
      const bottomBar = barEdge('[data-bar="bottom"]', 'top');
      // Within a pixel either way is rounding, not content.
      const top = topBar !== null && box.top < topBar - 1 && contentTop < topBar - 1;
      const bottom = bottomBar !== null && box.bottom > bottomBar + 1 && contentBottom > bottomBar + 1;
      if (top) under.top.add(scroller); else under.top.delete(scroller);
      if (bottom) under.bottom.add(scroller); else under.bottom.delete(scroller);
      publish();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    // Content that loads, grows or is replaced moves its ends without a scroll.
    const resize = new ResizeObserver(schedule);
    const watchChildren = () => {
      resize.disconnect();
      resize.observe(scroller);
      for (const child of scroller.children) resize.observe(child);
      schedule();
    };
    const children = new MutationObserver(watchChildren);
    children.observe(scroller, { childList: true });
    watchChildren();
    measure();
    scroller.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      children.disconnect();
      scroller.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      under.top.delete(scroller);
      under.bottom.delete(scroller);
      publish();
    };
  }, [ref]);
}
