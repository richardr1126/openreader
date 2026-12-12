'use client';

import type { SyntheticEvent } from 'react';
import { RangeInput } from '@openreader/ui';
import styles from './playback-speed-panel.module.css';

export const MIN_SPEED = 0.5;
export const MAX_SPEED = 3;

export function formatPlaybackSpeed(speed: number): string {
  return `${Number(speed.toFixed(2))}x`;
}

/** The browser playback-rate picker shared by the reader and the article player. */
export function PlaybackSpeedPanel({
  speed,
  onChange,
  onCommit,
  disabled = false,
}: {
  speed: number;
  onChange: (speed: number) => void;
  onCommit?: (speed: number) => void;
  disabled?: boolean;
}) {
  function commit(event: SyntheticEvent<HTMLInputElement>) {
    onCommit?.(event.currentTarget.valueAsNumber);
  }
  return (
    <div className={styles.panel}>
      <div className={styles.title}>Playback speed</div>
      <div className={styles.readings}>
        <span>{formatPlaybackSpeed(MIN_SPEED)}</span>
        <strong>{formatPlaybackSpeed(speed)}</strong>
        <span>{formatPlaybackSpeed(MAX_SPEED)}</span>
      </div>
      <RangeInput
        className={styles.slider}
        aria-label="Audio player speed"
        min={MIN_SPEED}
        max={MAX_SPEED}
        step={0.1}
        value={speed}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
        onMouseUp={commit}
        onKeyUp={commit}
        onTouchEnd={commit}
        onTouchCancel={commit}
      />
      <p className={styles.help}>Applies instantly without regenerating audio.</p>
    </div>
  );
}
