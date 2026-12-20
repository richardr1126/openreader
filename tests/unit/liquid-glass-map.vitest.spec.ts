import { describe, expect, it } from 'vitest';
import { displacementMap } from '../../packages/ui/src/liquid-glass';

/** The shift at a CSS pixel, from -1 to 1 on each axis (0 for none). */
function shiftAt(map: ReturnType<typeof displacementMap>, x: number, y: number) {
  const i = (y * map.width + x) * 4;
  return { dx: (map.data[i] - 128) / 127, dy: (map.data[i + 1] - 128) / 127 };
}

describe('liquid glass displacement map', () => {
  const map = displacementMap(200, 60, 16);

  it('leaves the middle of a pane true', () => {
    expect(shiftAt(map, 100, 30)).toEqual({ dx: 0, dy: 0 });
  });

  // Sampling outward would pull in pixels from beyond the pane, which the
  // backdrop does not hold, and leave a dark seam along the rim.
  it('bends every edge toward the middle, most at the rim', () => {
    expect(shiftAt(map, 0, 30).dx).toBeGreaterThan(0.8);
    expect(shiftAt(map, 199, 30).dx).toBeLessThan(-0.8);
    expect(shiftAt(map, 100, 0).dy).toBeGreaterThan(0.8);
    expect(shiftAt(map, 100, 59).dy).toBeLessThan(-0.8);
    expect(shiftAt(map, 4, 30).dx).toBeLessThan(shiftAt(map, 0, 30).dx);
  });

  it('bends a rounded corner along its diagonal', () => {
    const corner = shiftAt(map, 6, 6);
    expect(shiftAt(map, 0, 0)).toEqual({ dx: 0, dy: 0 });
    expect(corner.dx).toBeGreaterThan(0);
    expect(corner.dy).toBeGreaterThan(0);
  });

  it('draws a large pane at a reduced scale', () => {
    const coarse = displacementMap(1200, 400, 24, 0.5);
    expect([coarse.width, coarse.height]).toEqual([600, 200]);
  });
});
