/**
 * The List view's column headings, shared with its loading placeholder: a small
 * bar below the top bar that takes the same shape and the same fade to glass
 * (`data-bar`), floating with the top bar's gap or flush when that is docked.
 * Sticky offsets count from inside the scroller's padding, which already clears
 * the top bar.
 */
export const listHeadingsClass =
  'sticky top-0 z-10 px-safe-0 border-b border-line-soft glass-pane max-sm:glass-flush '
  + 'sm:top-(--top-bar-gap) sm:mx-(--top-bar-gap) sm:mt-(--top-bar-gap) sm:rounded-(--top-bar-radius) sm:border-b-0 '
  + 'sm:docked-header:top-0 sm:docked-header:m-0 sm:docked-header:glass-flush sm:docked-header:rounded-none sm:docked-header:border-b';

/** The rows below, inset with the headings so the columns line up. */
export const listRowsClass = '*:px-safe-0 sm:mx-(--top-bar-gap) sm:docked-header:mx-0';
