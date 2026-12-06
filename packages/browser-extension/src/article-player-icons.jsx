import React from 'react';
import { createRoot } from 'react-dom/client';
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
