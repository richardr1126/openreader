'use client';

import { cn } from '@openreader/ui';
import { CheckMarkIcon } from './window/finderIcons';

/**
 * Round selection toggle for a document tile/row/thumb. Hidden until hover or
 * focus on pointer devices, always visible on touch (where hover doesn't exist)
 * and whenever a selection is active. Over a cover it is a frosted ring that
 * lets the cover show through, rather than a solid disk punched into it.
 */
export function SelectCheck({
  checked,
  selectionActive,
  label,
  onToggle,
  overCover = false,
  className,
}: {
  checked: boolean;
  selectionActive: boolean;
  label: string;
  onToggle: () => void;
  /** Drawn over a document cover. */
  overCover?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onToggle();
      }}
      className={cn(
        'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition duration-fast ease-standard',
        'focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent',
        checked
          ? 'border-accent bg-accent text-background opacity-100'
          : overCover
            ? 'border-white/80 bg-black/15 text-transparent shadow-sm backdrop-blur-sm hover:bg-black/30 hover:text-white'
            : 'border-line bg-surface-solid text-transparent hover:border-accent-line hover:text-accent',
        !checked && !selectionActive && 'opacity-0 scale-90 group-hover:opacity-100 group-hover:scale-100 [@media(hover:none)]:opacity-100 [@media(hover:none)]:scale-100',
        className,
      )}
    >
      <CheckMarkIcon className="h-3 w-3" />
    </button>
  );
}
