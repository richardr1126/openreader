'use client';

import { ChevronUpDownIcon, SpeedometerIcon } from '@/components/icons/Icons';
import { useConfig } from '@/contexts/ConfigContext';
import { useCallback, useState } from 'react';
import { PopoverRoot, PopoverSurface, PopoverTrigger, Tooltip } from '@/components/ui';
import { formatPlaybackSpeed, PlaybackSpeedPanel } from './PlaybackSpeedPanel';

export { MIN_SPEED, MAX_SPEED } from './PlaybackSpeedPanel';

/**
 * Browser playback rate. It changes instantly and never regenerates audio;
 * the model's own speaking speed lives in the voice panel.
 */
export const SpeedControl = ({
  disabled = false,
  setAudioPlayerSpeedAndRestart,
}: {
  disabled?: boolean;
  setAudioPlayerSpeedAndRestart: (speed: number) => void;
}) => {
  const { audioPlayerSpeed } = useConfig();
  const [localAudioSpeed, setLocalAudioSpeed] = useState(audioPlayerSpeed);
  const [savedAudioSpeed, setSavedAudioSpeed] = useState(audioPlayerSpeed);
  if (savedAudioSpeed !== audioPlayerSpeed) {
    setSavedAudioSpeed(audioPlayerSpeed);
    setLocalAudioSpeed(audioPlayerSpeed);
  }

  const handleAudioSpeedChangeComplete = useCallback((speed: number) => {
    if (speed !== audioPlayerSpeed) {
      setAudioPlayerSpeedAndRestart(speed);
    }
  }, [audioPlayerSpeed, setAudioPlayerSpeedAndRestart]);

  return (
    <PopoverRoot className="relative">
      <Tooltip label="Playback speed" side="top">
      <PopoverTrigger
        disabled={disabled}
        aria-label={`Playback speed ${formatPlaybackSpeed(localAudioSpeed)}`}
        className="space-x-0.5 px-1.5 py-0.5 text-xs sm:space-x-1 sm:px-2 sm:py-1 sm:text-sm disabled:cursor-wait disabled:opacity-60"
      >
        <SpeedometerIcon className="h-3 w-3 sm:h-3.5 sm:w-3.5" />
        <span>{formatPlaybackSpeed(localAudioSpeed)}</span>
        <ChevronUpDownIcon className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
      </PopoverTrigger>
      </Tooltip>
      <PopoverSurface anchor="top">
        <PlaybackSpeedPanel
          speed={localAudioSpeed}
          onChange={setLocalAudioSpeed}
          onCommit={handleAudioSpeedChangeComplete}
        />
      </PopoverSurface>
    </PopoverRoot>
  );
};
