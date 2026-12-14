'use client';

import { useEffect } from 'react';

/**
 * Liquid glass refraction: what is behind a glass pane bends near its edges,
 * as through a thick lens, while its middle stays true.
 *
 * Each pane gets an SVG displacement filter shaped to its size and corner
 * radius, which the glass rules in styles.css put first in `backdrop-filter`
 * through `--glass-refract`. Only Chromium (Chrome, Edge, the desktop app)
 * applies an SVG filter there: WebKit ignores it (bug 245510) and Firefox drops
 * the whole value. So this sets `--glass-refract` only in Chromium, and every
 * other browser shows the same glass without the bending.
 */

/** Panes drawn by the glass rules, in the app and on the public pages. */
const GLASS_SELECTOR = '[class*="glass-pane"], [class*="glass-bar"], .lu-glass';

export type DisplacementMap = { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> };

/** How far in from the edge the glass bends, in CSS pixels. */
export function bezelWidth(height: number, radius: number): number {
  return Math.max(4, Math.min(height / 2, Math.max(radius, 12), 22));
}

/**
 * The displacement map for a rounded rectangle, at `scale` of its CSS size.
 * Red and green carry each pixel's horizontal and vertical shift, 128 for
 * none. Within the bezel a pixel samples from further toward the middle, most
 * at the very edge, so the page behind seems to curve over the rim.
 */
export function displacementMap(width: number, height: number, radius: number, scale = 1): DisplacementMap {
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const r = Math.min(radius, width / 2, height / 2);
  const bezel = bezelWidth(height, radius);
  const data = new Uint8ClampedArray(w * h * 4);
  const halfW = width / 2;
  const halfH = height / 2;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      // The pixel's centre in CSS pixels, relative to the middle.
      const px = (x + 0.5) / scale - halfW;
      const py = (y + 0.5) / scale - halfH;
      // Signed distance to the rounded edge (negative inside), and the
      // outward normal there.
      const qx = Math.abs(px) - (halfW - r);
      const qy = Math.abs(py) - (halfH - r);
      let distance: number;
      let nx: number;
      let ny: number;
      if (qx > 0 && qy > 0) {
        const length = Math.hypot(qx, qy);
        distance = length - r;
        nx = qx / length;
        ny = qy / length;
      } else if (qx > qy) {
        distance = qx - r;
        nx = 1;
        ny = 0;
      } else {
        distance = qy - r;
        nx = 0;
        ny = 1;
      }
      const depth = -distance;
      let dx = 0;
      let dy = 0;
      if (depth >= 0 && depth < bezel) {
        // A lens profile: strongest at the rim, easing to nothing.
        const strength = (1 - depth / bezel) ** 2;
        dx = -Math.sign(px) * nx * strength;
        dy = -Math.sign(py) * ny * strength;
      }
      const i = (y * w + x) * 4;
      data[i] = Math.round(128 + dx * 127);
      data[i + 1] = Math.round(128 + dy * 127);
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Large panes get a coarser map: the shift is smooth, and this keeps it cheap. */
const MAX_MAP_PIXELS = 160_000;

/** Chromium, desktop app included. iOS browsers are WebKit and say CriOS or EdgiOS. */
function supportsBackdropRefraction(): boolean {
  return /Chrome\//.test(navigator.userAgent);
}

function filterFor(defs: SVGDefsElement, width: number, height: number, radius: number): string {
  const id = `liquid-glass-${width}x${height}r${radius}`;
  if (defs.querySelector(`#${CSS.escape(id)}`)) return id;
  const scale = Math.min(1, Math.sqrt(MAX_MAP_PIXELS / (width * height)));
  const map = displacementMap(width, height, radius, scale);
  const canvas = document.createElement('canvas');
  canvas.width = map.width;
  canvas.height = map.height;
  canvas.getContext('2d')?.putImageData(new ImageData(map.data, map.width, map.height), 0, 0);

  const filter = document.createElementNS(SVG_NS, 'filter');
  filter.id = id;
  for (const [name, value] of Object.entries({
    x: '0', y: '0', width: String(width), height: String(height),
    filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB',
  })) filter.setAttribute(name, value);
  const image = document.createElementNS(SVG_NS, 'feImage');
  for (const [name, value] of Object.entries({
    href: canvas.toDataURL(), x: '0', y: '0', width: String(width), height: String(height),
    preserveAspectRatio: 'none', result: 'map',
  })) image.setAttribute(name, value);
  const displace = document.createElementNS(SVG_NS, 'feDisplacementMap');
  for (const [name, value] of Object.entries({
    in: 'SourceGraphic', in2: 'map', scale: String(Math.round(bezelWidth(height, radius) * 2)),
    xChannelSelector: 'R', yChannelSelector: 'G',
  })) displace.setAttribute(name, value);
  filter.append(image, displace);
  defs.append(filter);
  return id;
}

/** Mount once, in the root layout: it shapes a filter for every glass pane. */
export function LiquidGlassFilters() {
  useEffect(() => {
    if (!supportsBackdropRefraction()) return;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.style.position = 'absolute';
    const defs = document.createElementNS(SVG_NS, 'defs');
    svg.append(defs);
    document.body.append(svg);

    const watched = new Set<HTMLElement>();
    const resize = new ResizeObserver((entries) => {
      for (const entry of entries) shape(entry.target as HTMLElement);
      prune();
    });
    const shape = (element: HTMLElement) => {
      const width = Math.round(element.offsetWidth);
      const height = Math.round(element.offsetHeight);
      if (width < 8 || height < 8) return;
      const radius = Math.round(parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0);
      element.style.setProperty('--glass-refract', `url(#${filterFor(defs, width, height, radius)})`);
    };
    // Filters no pane uses any more, after a pane resized or left.
    const prune = () => {
      const used = new Set<string>();
      for (const element of watched) {
        const value = element.style.getPropertyValue('--glass-refract');
        if (value) used.add(value.slice(5, -1));
      }
      for (const filter of Array.from(defs.children)) if (!used.has(filter.id)) filter.remove();
    };
    let frame = 0;
    const scan = () => {
      frame = 0;
      const current = new Set(document.querySelectorAll<HTMLElement>(GLASS_SELECTOR));
      for (const element of watched) {
        if (current.has(element)) continue;
        resize.unobserve(element);
        watched.delete(element);
      }
      for (const element of current) {
        if (watched.has(element)) continue;
        watched.add(element);
        resize.observe(element);
      }
      prune();
    };
    // Panes come and go with the elements that hold them; text changes, as
    // in a reader, never add one.
    const mutations = new MutationObserver((records) => {
      if (frame) return;
      const elementsMoved = records.some((record) =>
        [...record.addedNodes, ...record.removedNodes].some((node) => node.nodeType === Node.ELEMENT_NODE));
      if (elementsMoved) frame = requestAnimationFrame(scan);
    });
    mutations.observe(document.body, { childList: true, subtree: true });
    scan();
    return () => {
      cancelAnimationFrame(frame);
      mutations.disconnect();
      resize.disconnect();
      for (const element of watched) element.style.removeProperty('--glass-refract');
      svg.remove();
    };
  }, []);
  return null;
}
