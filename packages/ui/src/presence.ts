'use client';

import { useEffect, useState, type TransitionEvent } from 'react';

/**
 * Keeps an element mounted while it animates out. Give the element
 * `presenceProps`, enter styles with `starting:` classes and exit styles with
 * `data-[closing]:` classes. `settled` turns true once the enter transition
 * ends. A timer stands in when no transition runs (reduced motion, hidden).
 */
export function usePresence(show: boolean, fallbackMs = 700) {
  const [mounted, setMounted] = useState(show);
  const [settled, setSettled] = useState(show);
  if (show && !mounted) setMounted(true);
  if (!show && settled) setSettled(false);
  const closing = mounted && !show;

  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => setMounted(false), fallbackMs);
    return () => clearTimeout(timer);
  }, [closing, fallbackMs]);

  useEffect(() => {
    if (!show || settled) return;
    const timer = setTimeout(() => setSettled(true), fallbackMs);
    return () => clearTimeout(timer);
  }, [show, settled, fallbackMs]);

  const onTransitionEnd = (event: TransitionEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (show) setSettled(true);
    else setMounted(false);
  };

  return {
    mounted,
    closing,
    settled,
    presenceProps: { onTransitionEnd, 'data-closing': closing ? '' : undefined },
  };
}
