import { RefObject, useState, useLayoutEffect } from 'react';
import { debounce } from '@/lib/client/pdf';

interface UsePDFResizeResult {
  containerWidth: number;
  containerHeight: number;
  setContainerWidth: (width: number) => void;
}

export function usePDFResize(
  containerRef: RefObject<HTMLDivElement | null>
): UsePDFResizeResult {
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [containerHeight, setContainerHeight] = useState<number>(0);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    // Match ResizeObserver's content box before the first paint. clientWidth
    // includes padding; mixing the two sizes caused a delayed scale change
    // that rebuilt the text layer just after the reader became selectable.
    const style = getComputedStyle(container);
    const padding = (value: string) => Number.parseFloat(value) || 0;
    setContainerWidth(container.clientWidth - padding(style.paddingLeft) - padding(style.paddingRight));
    setContainerHeight(container.clientHeight - padding(style.paddingTop) - padding(style.paddingBottom));

    const debouncedResize = debounce((width: unknown) => {
      setContainerWidth(Number(width));
    }, 150);

    const debouncedResizeHeight = debounce((height: unknown) => {
      setContainerHeight(Number(height));
    }, 150);

    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width;
      const height = entries[0]?.contentRect.height;

      if (width) debouncedResize(width);
      if (height) debouncedResizeHeight(height);
    });

    observer.observe(container);
    return () => {
      observer.disconnect();
    };
  }, [containerRef]);

  return { containerWidth, containerHeight, setContainerWidth };
}
