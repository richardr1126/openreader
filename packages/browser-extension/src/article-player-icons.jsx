import React from 'react';
import { createRoot } from 'react-dom/client';
import { PlaybackSpeedPanel } from '../../../src/components/player/PlaybackSpeedPanel';
import {
  ChevronUpDownIcon, CrosshairIcon, ExternalLinkIcon, PauseIcon, PlayIcon, ReturnIcon, SkipBackwardIcon, SkipForwardIcon, SpeedometerIcon, XIcon,
} from '../../../src/components/icons/Icons';

export function mountArticlePlayerIcons() {
  const icons = {
    play: <><PlayIcon className="play-icon" /><PauseIcon className="pause-icon" /></>,
    skipBackward: <SkipBackwardIcon />,
    skipForward: <SkipForwardIcon />,
    speed: <SpeedometerIcon />,
    speedChevron: <ChevronUpDownIcon />,
    follow: <CrosshairIcon />,
    return: <ReturnIcon />,
    reader: <ExternalLinkIcon />,
    close: <XIcon />,
  };
  for (const element of document.querySelectorAll('[data-icon]')) {
    createRoot(element).render(icons[element.dataset.icon]);
  }
}


export function mountArticleSpeedPanel(element, onChange) {
  const root = createRoot(element);
  return {
    render(speed) { root.render(<PlaybackSpeedPanel speed={speed} onChange={onChange} />); },
    dispose() { root.unmount(); },
  };
}
