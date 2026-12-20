import { IconButton, Tooltip } from '@openreader/ui';

/** A reader's page scale, or its column width when the text reflows. */
export interface ZoomSetting {
  value: number;
  onIncrease: () => void;
  onDecrease: () => void;
  min: number;
  max: number;
}

/** `shortcuts` shows the − and = keys in the buttons' tooltips. */
export function ZoomControl({ value, onIncrease, onDecrease, min, max, shortcuts = false }: ZoomSetting & { shortcuts?: boolean }) {
  return (
    <div role="group" className="flex items-center gap-1 select-none" aria-label="Zoom controls">
      <Tooltip label="Zoom out" shortcut={shortcuts ? '−' : undefined}>
        <IconButton
          onClick={onDecrease}
          disabled={value <= min}
          size="sm"
          className="h-6 w-6 text-sm leading-none"
          aria-label="Zoom out"
        >
          −
        </IconButton>
      </Tooltip>
      <span className="text-xs tabular-nums w-10 text-center text-soft">{value}%</span>
      <Tooltip label="Zoom in" shortcut={shortcuts ? '=' : undefined}>
        <IconButton
          onClick={onIncrease}
          disabled={value >= max}
          size="sm"
          className="h-6 w-6 text-sm leading-none"
          aria-label="Zoom in"
        >
          ＋
        </IconButton>
      </Tooltip>
    </div>
  );
}
