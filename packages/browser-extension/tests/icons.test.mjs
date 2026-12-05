import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { fileURLToPath } from 'node:url';
import { LANDING_CORNER_RATIO, loadBrand, renderBrand, renderSafariAppIcon } from '../scripts/icons.mjs';

test('rounded artwork matches the landing header and stays transparent at every icon scale', async () => {
  const css = await readFile(new URL('../../../src/app/(public)/lumen.css', import.meta.url), 'utf8');
  const logoStyle = css.match(/\.lu-logo img\s*\{([^}]+)\}/)?.[1] ?? '';
  const measure = name => Number(logoStyle.match(new RegExp('(?:^|;)' + '\\s*' + name + '\\s*:\\s*([\\d.]+)rem'))?.[1]);
  assert.equal(LANDING_CORNER_RATIO, measure('border-radius') / measure('width'));
  const art = await loadBrand(fileURLToPath(new URL('..', import.meta.url)));
  for (const size of [16, 32, 48, 128, 192]) {
    const icon = await loadImage(renderBrand(art, size));
    assert.equal(icon.width, size);
    assert.equal(icon.height, size);
    const context = createCanvas(size, size).getContext('2d');
    context.drawImage(icon, 0, 0);
    const pixel = (x, y) => [...context.getImageData(x, y, 1, 1).data];
    const j = size - 1;
    for (const [x, y] of [[0, 0], [0, j], [j, 0], [j, j]]) assert.equal(pixel(x, y)[3], 0);
    const [r, g, b, a] = pixel(size >> 1, size >> 1);
    assert.ok(Math.max(r, g, b) < 30, 'center retains the black iOS glyph');
    assert.equal(a, 255);
  }
});

test('Safari companion app icon has a white frame and a distinct extension badge', async () => {
  const art = await loadBrand(fileURLToPath(new URL('..', import.meta.url)));
  for (const size of [16, 32, 256, 1024]) {
    const icon = await loadImage(renderSafariAppIcon(art, size));
    const context = createCanvas(size, size).getContext('2d');
    context.drawImage(icon, 0, 0);
    const pixel = (x, y) => [...context.getImageData(Math.floor(size * x), Math.floor(size * y), 1, 1).data];
    for (const x of [0, 0.99]) {
      for (const y of [0, 0.99]) assert.equal(pixel(x, y)[3], 0);
    }
    assert.deepEqual(pixel(0.5, 0.16), [255, 255, 255, 255], 'white frame');
    assert.deepEqual(pixel(0.5, 0.31), [238, 51, 66, 255], 'red brand tile');
    assert.deepEqual(pixel(0.54, 0.70), [238, 51, 66, 255], 'red stays visible beside the badge');
    const [r, g, b, a] = pixel(0.715, 0.72);
    assert.ok(Math.max(r, g, b) < 75, 'dark puzzle piece');
    assert.equal(a, 255);
  }
});
