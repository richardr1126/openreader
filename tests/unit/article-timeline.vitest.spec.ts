import { describe, expect, test } from 'vitest';
import { articleSeekTarget, articleTimeline } from '../../packages/browser-extension/src/article-timeline.js';
import { isTimelineEstimated, measureTimelineAhead, readyTimelineBands } from '@/lib/client/tts/playback-timeline-track';

const rows = [
  { ordinal: 0, startMs: 0, endMs: 2000, durationMs: 2000, generated: true },
  { ordinal: 1, startMs: 2000, endMs: 6000, durationMs: 4000, generated: true },
  { ordinal: 2, startMs: 6000, endMs: 10000, durationMs: 4000, generated: false },
  { ordinal: 3, startMs: 10000, endMs: 14000, durationMs: 4000, generated: true },
  { ordinal: 4, startMs: 14000, endMs: 17000, durationMs: 3000, generated: true },
];

describe('on-page timeline', () => {
  const layout = articleTimeline({ segments: rows }, { firstOrdinal: 1, lastOrdinal: 3 });

  test('excludes extra saved-document text and shows scattered ready audio, not a single filled percent', () => {
    expect(layout?.baseMs).toBe(2000);
    expect(layout?.durationMs).toBe(12000);
    expect(readyTimelineBands(layout)).toEqual([{ start: 0, end: 1 / 3 }, { start: 2 / 3, end: 1 }]);
    expect(isTimelineEstimated(layout)).toBe(true);
  });

  test('counts only the continuous runway, in listening time at the current speed', () => {
    expect(measureTimelineAhead(layout, 1, 1.5)?.wallMs).toBe(2000);
    expect(measureTimelineAhead(layout, 5, 1)?.wallMs).toBe(0);
  });

  test('scrubs within ready audio, snaps to the start of an ungenerated segment, and stays in the article', () => {
    expect(articleSeekTarget(layout, 1.75)).toEqual({ ordinal: 1, offset: 1.75 });
    expect(articleSeekTarget(layout, 5)).toEqual({ ordinal: 2, offset: 0 });
    expect(articleSeekTarget(layout, 99)).toEqual({ ordinal: 3, offset: 3.999 });
    expect(articleSeekTarget(null, 0)).toBeNull();
  });
});

test('undo returns to the original sentence after an earlier duration changes', async () => {
  const { parseHTML } = await import('linkedom');
  const { bindArticleTimeline } = await import('../../packages/browser-extension/src/article-timeline.js');
  const { document, Event } = parseHTML(`
    <input id="article-scrubber"><i id="article-rail"></i><i id="article-heard"></i><i id="article-ready"></i>
    <span id="article-time"></span><span id="article-ahead"><strong></strong></span><span id="article-ahead-details"></span>
    <button id="article-undo-scrub" hidden></button>`);
  const visits: unknown[] = [];
  const binding = bindArticleTimeline(document, (target: unknown) => visits.push(target));
  const input = document.querySelector<HTMLInputElement>('#article-scrubber')!;
  Object.defineProperty(input, 'valueAsNumber', { get: () => Number(input.value) });
  const mapping = { firstOrdinal: 0, lastOrdinal: 3 };
  const grid = { sessionId: 'one', segments: rows };
  try {
    binding!.update(grid, mapping, 5, 1, false);
    input.value = '11';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('pointerup'));
    expect(visits).toEqual([{ ordinal: 3, offset: 1 }]);
    // The first correction moves the original 5s timestamp into row zero.
    const corrected = { sessionId: 'one', segments: rows.map((row, index) => index === 0
      ? { ...row, durationMs: 6000, endMs: 6000 }
      : { ...row, startMs: row.startMs + 4000, endMs: row.endMs + 4000 }) };
    binding!.update(corrected, mapping, 15, 1, false);
    document.querySelector<HTMLButtonElement>('#article-undo-scrub')!.click();
    expect(visits.at(-1)).toEqual({ ordinal: 1, offset: 0 });
  } finally { binding!.dispose(); }
});
