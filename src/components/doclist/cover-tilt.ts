import type { PointerEvent } from 'react';

/**
 * A cover leans toward the mouse, with a soft light where it points, and its
 * picture (`cover-tilt-image`) shifts against the pointer. The handlers only
 * write `--pointer-x` and `--pointer-y`, from -1 to 1, on the element, once a
 * frame, and the `cover-tilt` utilities draw them, so moving the mouse never
 * renders React. Touch, pen and reduced motion get none.
 */

// The cover's box at rest, measured when the pointer enters: once it leans,
// its box would follow the tilt and feed back into it.
const rests = new WeakMap<HTMLElement, { rect: DOMRect; frame: number; settle: number }>();

// How long the rise and first lean glide in (the `cover-tilt` transition)
// before the cover follows the mouse closely.
const SETTLE_MS = 480;

function reducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function onPointerEnter(event: PointerEvent<HTMLElement>) {
  if (event.pointerType !== 'mouse' || reducedMotion()) return;
  const element = event.currentTarget;
  const settle = window.setTimeout(() => { element.dataset.following = ''; }, SETTLE_MS);
  rests.set(element, { rect: element.getBoundingClientRect(), frame: 0, settle });
}

function onPointerMove(event: PointerEvent<HTMLElement>) {
  const element = event.currentTarget;
  const rest = rests.get(element);
  if (!rest || event.pointerType !== 'mouse') return;
  const x = Math.min(1, Math.max(0, (event.clientX - rest.rect.left) / rest.rect.width));
  const y = Math.min(1, Math.max(0, (event.clientY - rest.rect.top) / rest.rect.height));
  cancelAnimationFrame(rest.frame);
  rest.frame = requestAnimationFrame(() => {
    element.style.setProperty('--pointer-x', (x * 2 - 1).toFixed(3));
    element.style.setProperty('--pointer-y', (y * 2 - 1).toFixed(3));
    element.dataset.tilting = '';
  });
}

function onPointerLeave(event: PointerEvent<HTMLElement>) {
  const element = event.currentTarget;
  const rest = rests.get(element);
  if (!rest) return;
  cancelAnimationFrame(rest.frame);
  window.clearTimeout(rest.settle);
  rests.delete(element);
  element.style.removeProperty('--pointer-x');
  element.style.removeProperty('--pointer-y');
  delete element.dataset.tilting;
  delete element.dataset.following;
}

export const coverTiltHandlers = { onPointerEnter, onPointerMove, onPointerLeave };
