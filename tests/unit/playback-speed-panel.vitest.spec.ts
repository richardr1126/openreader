import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { expect, test } from 'vitest';
import { PlaybackSpeedPanel, formatPlaybackSpeed } from '@/components/player/PlaybackSpeedPanel';

test('the shared speed panel exposes the reader’s continuous playback-rate gauge and labels', () => {
  const markup = renderToStaticMarkup(createElement(PlaybackSpeedPanel, { speed: 1.4, onChange: () => {} }));
  const { document } = parseHTML(markup);
  const gauge = document.querySelector('input[type=range]');
  expect(gauge).not.toBeNull();
  expect(gauge?.getAttribute('aria-label')).toBe('Audio player speed');
  expect(gauge?.getAttribute('min')).toBe('0.5');
  expect(gauge?.getAttribute('max')).toBe('3');
  expect(gauge?.getAttribute('step')).toBe('0.1');
  expect(gauge?.getAttribute('value')).toBe('1.4');
  expect(gauge?.getAttribute('style')).toMatch(/--range-progress:36/);
  expect(document.querySelector('strong')?.textContent).toBe('1.4x');
  expect(document.toString()).toContain('Applies instantly without regenerating audio.');
  expect(formatPlaybackSpeed(1.0001)).toBe('1x');
});
