import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createCanvas, loadImage, Path2D } from '@napi-rs/canvas';
import { resolve } from 'node:path';

// Match the public header's 0.45rem rounding on its 1.6rem logo tile.
export const LANDING_CORNER_RATIO = 0.45 / 1.6;
const BROWSER_SIZES = [16, 32, 48, 128];
const MAC_SIZES = [16, 32, 128, 256, 512];

export async function loadBrand(root) {
  const glyph = await loadImage(await readFile(resolve(root, 'artwork/reader-glyph.png')));
  const size = 1024;
  const flat = createCanvas(size, size);
  const context = flat.getContext('2d');
  // Flatten the iOS Icon Composer default layer, keeping its original scale
  // and offset. Use the landing logo's red without Apple's glass or lighting.
  context.fillStyle = '#ee3342';
  context.fillRect(0, 0, size, size);
  const scale = 0.72;
  const inset = size * (1 - scale) / 2;
  context.drawImage(glyph, inset - 11, inset, size * scale, size * scale);
  return flat;
}

function brandTile(image, size) {
  const canvas = createCanvas(size, size);
  const context = canvas.getContext('2d');
  context.beginPath();
  context.roundRect(0, 0, size, size, size * LANDING_CORNER_RATIO);
  context.clip();
  context.drawImage(image, 0, 0, size, size);
  return canvas;
}

export function renderBrand(image, size) {
  return brandTile(image, size).toBuffer('image/png');
}

// The bare puzzle silhouette stays legible in Finder's small icon sizes.
const puzzlePiece = new Path2D(
  'M4 6 H8 V4 A2.5 2.5 0 0 1 13 4 V6 H17 Q19 6 19 8 V11 H20.5 A2.5 2.5 0 0 1 20.5 16 H19 V20 Q19 22 17 22 H13 V20.5 A2.5 2.5 0 0 0 8 20.5 V22 H4 Q2 22 2 20 V16 H3.5 A2.5 2.5 0 0 0 3.5 11 H2 V8 Q2 6 4 6 Z'
);

export function renderSafariAppIcon(image, size) {
  const canvas = createCanvas(size, size);
  const context = canvas.getContext('2d');
  const tile = Math.round(size * 0.82);
  const offset = (size - tile) / 2;
  const frame = new Path2D();
  frame.roundRect(offset, offset, tile, tile, tile * LANDING_CORNER_RATIO);
  context.fillStyle = '#ffffff';
  context.fill(frame);
  context.strokeStyle = '#d8dbe0';
  context.lineWidth = Math.max(0.6, size * 0.006);
  context.stroke(frame);

  const brandSize = Math.round(size * 0.53);
  const brandOffset = size * 0.216;
  context.drawImage(brandTile(image, brandSize), brandOffset, brandOffset, size * 0.53, size * 0.53);

  // Enlarge the bare puzzle piece in place, anchoring its bottom-right bounds.
  const badgeScale = 0.30 / 24;
  context.save();
  context.translate(size * (0.858625 - 23 * badgeScale), size * (0.84625 - 22 * badgeScale));
  context.scale(size * badgeScale, size * badgeScale);
  context.fillStyle = '#20242b';
  context.fill(puzzlePiece);
  context.restore();
  return canvas.toBuffer('image/png');
}

export async function writeBrowserIcons(image, outDir) {
  await mkdir(resolve(outDir, 'icons'), { recursive: true });
  const icons = Object.fromEntries(BROWSER_SIZES.map(size => [size, 'icons/' + size + '.png']));
  await Promise.all(BROWSER_SIZES.map(size => writeFile(resolve(outDir, icons[size]), renderBrand(image, size))));
  return icons;
}

export async function writeMacIcons(image, outDir) {
  const catalog = resolve(outDir, 'AppArtwork.xcassets');
  const appIcon = resolve(catalog, 'AppIcon.appiconset');
  await mkdir(appIcon, { recursive: true });
  const info = { author: 'xcode', version: 1 };
  const images = [];
  for (const size of MAC_SIZES) {
    for (const scale of [1, 2]) {
      const filename = 'OpenReader-' + size + '@' + scale + 'x.png';
      await writeFile(resolve(appIcon, filename), renderSafariAppIcon(image, size * scale));
      images.push({ idiom: 'mac', size: size + 'x' + size, scale: scale + 'x', filename });
    }
  }
  await Promise.all([
    writeFile(resolve(catalog, 'Contents.json'), JSON.stringify({ info }, null, 2)),
    writeFile(resolve(appIcon, 'Contents.json'), JSON.stringify({ images, info }, null, 2)),
    writeFile(resolve(outDir, 'Icon.png'), renderBrand(image, 192)),
  ]);
}
