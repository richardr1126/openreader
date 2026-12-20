'use client';

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';

export type TooltipSide = 'top' | 'bottom';


const OPEN_DELAY_MS = 450;
/** Moving between controls soon after a tooltip closes shows the next one at once. */
const WARM_WINDOW_MS = 400;
const GAP_PX = 8;
const VIEWPORT_MARGIN_PX = 8;

let lastClosedAt = 0;

function anchorOf(wrapper: HTMLElement | null): HTMLElement | null {
  // An open Base UI popover puts focus guards beside its trigger.
  const child = wrapper?.querySelector(':scope > :not([data-base-ui-focus-guard])');
  return child instanceof HTMLElement ? child : null;
}

/** Popups own the space under their trigger while open. */
function anchorIsExpanded(anchor: HTMLElement) {
  return anchor.getAttribute('aria-expanded') === 'true';
}

/** A key or chord shown beside a label, in tooltips and menu rows. */
export function KeyHint({ children }: { children: string }) {
  return (
    <kbd className="ml-auto rounded border border-line-soft bg-surface-sunken px-1 font-sans text-[10px] font-medium leading-4 text-soft">
      {children}
    </kbd>
  );
}

/**
 * A hover and keyboard-focus label for one control. A control that opens
 * several actions passes their `icons`, previewed beside the label. The wrapper is
 * layout-neutral (`display: contents`), so it can sit inside flex, grid and
 * headless-ui trigger compositions without changing them. The label mirrors
 * the control's accessible name, which stays on the control itself.
 */
export function Tooltip({
  label,
  shortcut,
  icons,
  side = 'bottom',
  pressToggles = false,
  children,
}: {
  label: ReactNode;
  /** Shown as a key hint after the label, e.g. "Space" or "Esc". */
  shortcut?: string;
  /** The actions a combined control opens, shown as icons after the label. */
  icons?: readonly ReactNode[];
  side?: TooltipSide;
  /**
   * For explanations rather than names: a press pins the card open (and a
   * second press closes it), so touch screens, which never hover, can read it.
   * The label may then wrap over several lines.
   */
  pressToggles?: boolean;
  children: ReactElement;
}) {
  const id = useId();
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  /** Where the open card mounts: an open modal dialog sits in the top layer, above the page. */
  const [host, setHost] = useState<HTMLElement | null>(null);
  const open = host !== null;
  const show = () => setHost(wrapperRef.current?.closest('dialog') ?? document.body);
  const openRef = useRef(false);
  /** Opened by a press rather than hover, so leaving the control keeps it. */
  const pinnedRef = useRef(false);
  const [position, setPosition] = useState<{
    left: number;
    top: number;
    below: boolean;
  } | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const hide = useCallback(() => {
    clearTimer();
    if (openRef.current) lastClosedAt = Date.now();
    pinnedRef.current = false;
    setHost(null);
    setPosition(null);
  }, []);

  const scheduleShow = () => {
    const anchor = anchorOf(wrapperRef.current);
    if (!anchor || anchorIsExpanded(anchor)) return;
    clearTimer();
    if (Date.now() - lastClosedAt < WARM_WINDOW_MS) {
      show();
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      const current = anchorOf(wrapperRef.current);
      if (current && !anchorIsExpanded(current)) show();
    }, OPEN_DELAY_MS);
  };

  const handlePointerOver = (event: PointerEvent) => {
    if (event.pointerType === 'touch') return;
    const from = event.relatedTarget as Node | null;
    if (from && wrapperRef.current?.contains(from)) return;
    scheduleShow();
  };

  const handlePointerOut = (event: PointerEvent) => {
    if (pinnedRef.current) return;
    const to = event.relatedTarget as Node | null;
    if (to && wrapperRef.current?.contains(to)) return;
    // A tooltip keyboard focus opened stays until focus leaves.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && wrapperRef.current?.contains(focused) && focused.matches(':focus-visible')) return;
    hide();
  };

  const handleFocus = (event: FocusEvent) => {
    if (event.target instanceof HTMLElement && event.target.matches(':focus-visible')) scheduleShow();
  };

  const handleClick = () => {
    if (pinnedRef.current) { hide(); return; }
    clearTimer();
    pinnedRef.current = true;
    show();
  };

  useEffect(() => clearTimer, []);

  useLayoutEffect(() => {
    openRef.current = open;
  }, [open]);

  const place = useCallback(() => {
    const anchor = anchorOf(wrapperRef.current);
    const tip = tooltipRef.current;
    if (!anchor || !tip || !anchor.isConnected) {
      hide();
      return;
    }
    const a = anchor.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const fitsBelow = a.bottom + GAP_PX + t.height <= window.innerHeight - VIEWPORT_MARGIN_PX;
    const fitsAbove = a.top - GAP_PX - t.height >= VIEWPORT_MARGIN_PX;
    const placeBelow = side === 'bottom' ? fitsBelow || !fitsAbove : !fitsAbove && fitsBelow;
    const anchorCentre = a.left + a.width / 2;
    const maxLeft = window.innerWidth - VIEWPORT_MARGIN_PX - t.width;
    const left = Math.max(VIEWPORT_MARGIN_PX, Math.min(anchorCentre - t.width / 2, maxLeft));
    setPosition({
      left,
      top: placeBelow ? a.bottom + GAP_PX : a.top - GAP_PX - t.height,
      below: placeBelow,
    });
  }, [side, hide]);

  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };
    // A pinned card closes on a press anywhere else.
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) hide();
    };
    // A pinned card follows its control, since a press can land while a scroll settles.
    const onScroll = () => (pinnedRef.current ? place() : hide());
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', hide);
    // The control's own popup may open after its label did.
    const anchor = anchorOf(wrapperRef.current);
    const yieldToPopup = () => anchor && anchorIsExpanded(anchor) && hide();
    const expansion = new MutationObserver(yieldToPopup);
    if (anchor) expansion.observe(anchor, { attributeFilter: ['aria-expanded'] });
    yieldToPopup();
    return () => {
      expansion.disconnect();
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', hide);
    };
  }, [open, hide, place]);

  return (
    <span
      ref={wrapperRef}
      className="contents"
      onPointerOver={handlePointerOver}
      onPointerOut={handlePointerOut}
      onPointerDown={pressToggles ? undefined : hide}
      onClick={pressToggles ? handleClick : undefined}
      onFocus={handleFocus}
      onBlur={hide}
    >
      {children}
      {host && createPortal(
        <div
          ref={tooltipRef}
          id={id}
          role="tooltip"
          style={position ? { left: position.left, top: position.top } : { left: 0, top: 0 }}
          className={cn(
            'glass-pane pointer-events-none fixed! z-100 max-w-72 rounded-md text-[11px] leading-tight',
            'transition-[opacity,transform] duration-base ease-standard motion-reduce:transition-none',
            position?.below ? 'origin-top' : 'origin-bottom',
            position ? 'scale-100 opacity-100' : 'scale-95 opacity-0',
          )}
        >
          <div className={cn('relative flex items-center gap-2 px-2.5 py-1.5', pressToggles ? 'w-max max-w-72 font-normal leading-4' : 'whitespace-nowrap font-medium')}>
            <span>{label}</span>
            {icons?.length ? (
              <span aria-hidden className="flex items-center gap-1 border-l border-line-soft pl-2 text-soft [&_svg]:h-3 [&_svg]:w-3">
                {icons.map((icon, index) => <span key={index} className="flex">{icon}</span>)}
              </span>
            ) : null}
            {shortcut ? <KeyHint>{shortcut}</KeyHint> : null}
          </div>
        </div>,
        host,
      )}
    </span>
  );
}
