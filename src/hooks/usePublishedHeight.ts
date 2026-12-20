'use client';

import { useLayoutEffect, type RefObject } from 'react';

/**
 * Publishes an element's height as a CSS custom property on <body>, for a bar
 * that lies over content which scrolls under it: the content pads by it so its
 * ends stay clear of the bar. On <body>, because the EPUB theme watches <html>'s
 * style. Removed on unmount.
 */
export function usePublishedHeight(ref: RefObject<HTMLElement | null>, property: string): void {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const root = document.body;
    const publish = () => root.style.setProperty(property, `${Math.ceil(element.getBoundingClientRect().height)}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(element);
    window.addEventListener('resize', publish);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', publish);
      root.style.removeProperty(property);
    };
  }, [ref, property]);
}
