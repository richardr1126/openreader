import React from 'react';
import { createRoot } from 'react-dom/client';
import {
  ChevronUpDownIcon, ExternalLinkIcon, PauseIcon, PlayIcon, SpeedometerIcon, TextCursorIcon, XIcon,
} from '../../../src/components/icons/Icons';

export function mountArticlePlayerIcons() {
  const icons = {
    play: <><PlayIcon className="play-icon" /><PauseIcon className="pause-icon" /></>,
    speed: <SpeedometerIcon />,
    speedChevron: <ChevronUpDownIcon />,
    jump: <TextCursorIcon />,
    reader: <ExternalLinkIcon />,
    close: <XIcon />,
  };
  for (const element of document.querySelectorAll('[data-icon]')) {
    createRoot(element).render(icons[element.dataset.icon]);
  }
}
