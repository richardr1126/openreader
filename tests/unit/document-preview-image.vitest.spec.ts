import { createCanvas } from '@napi-rs/canvas';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ fetchExternal: vi.fn() }));
vi.mock('@openreader/runtime-config/external-fetch', () => ({ fetchExternal: state.fetchExternal }));

const { firstMarkdownImageSource, imageHeader, loadMarkdownCoverImage } = await import('../../packages/compute-worker/src/jobs/document-preview-image');

function picture(width: number, height: number, mime: 'image/png' | 'image/jpeg' | 'image/webp'): Buffer {
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').fillRect(0, 0, width, height);
  return mime === 'image/png' ? canvas.toBuffer('image/png') : mime === 'image/jpeg' ? canvas.toBuffer('image/jpeg') : canvas.toBuffer('image/webp');
}

describe('Markdown cover image', () => {
  beforeEach(() => { state.fetchExternal.mockReset(); });

  test('takes the first image, whichever way it is written', () => {
    expect(firstMarkdownImageSource('Intro\n\n<img alt="a" src="https://a.test/html.png">\n\n![b](https://a.test/md.png "t")')).toBe('https://a.test/html.png');
    expect(firstMarkdownImageSource('![b](<https://a.test/md.png>)\n<img src="https://a.test/later.png">')).toBe('https://a.test/md.png');
    expect(firstMarkdownImageSource('![Cover][art]\n\n[art]: https://a.test/ref.jpg "Art"')).toBe('https://a.test/ref.jpg');
    expect(firstMarkdownImageSource('No pictures, only a [link](https://a.test).')).toBeNull();
    expect(firstMarkdownImageSource(`${'Long opening. '.repeat(3000)}\n\n![late](https://a.test/late.png)`)).toBeNull();
  });

  test('reads an embedded image whole, however long its address', () => {
    const data = `data:image/png;base64,${'A'.repeat(200_000)}`;
    expect(firstMarkdownImageSource(`# Title\n\n![cover](${data})\n`)).toBe(data);
  });

  test('reads each accepted format\'s size from its header', () => {
    expect(imageHeader(picture(30, 20, 'image/png'))).toEqual({ format: 'png', width: 30, height: 20 });
    expect(imageHeader(picture(31, 21, 'image/jpeg'))).toEqual({ format: 'jpeg', width: 31, height: 21 });
    expect(imageHeader(picture(32, 22, 'image/webp'))).toMatchObject({ format: 'webp', width: 32, height: 22 });
    expect(imageHeader(Buffer.from('GIF89a\x10\x00\x08\x00', 'latin1'))).toEqual({ format: 'gif', width: 16, height: 8 });
    expect(imageHeader(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
  });

  test('uses an embedded image without fetching anything', async () => {
    const png = picture(40, 30, 'image/png');
    await expect(loadMarkdownCoverImage(`data:image/png;base64,${png.toString('base64')}`)).resolves.toEqual(png);
    await expect(loadMarkdownCoverImage(`data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`)).resolves.toBeNull();
    await expect(loadMarkdownCoverImage('images/local.png')).resolves.toBeNull();
    expect(state.fetchExternal).not.toHaveBeenCalled();
  });

  test('fetches a public image through the guarded fetch and refuses what is not a bounded picture', async () => {
    const jpeg = picture(50, 40, 'image/jpeg');
    state.fetchExternal.mockResolvedValueOnce({ body: jpeg });
    await expect(loadMarkdownCoverImage('https://a.test/cover.jpg')).resolves.toEqual(jpeg);
    const options = state.fetchExternal.mock.calls[0][1];
    expect(options.acceptsContentType('image/svg+xml')).toBe(false);
    expect(options.acceptsContentType('text/html')).toBe(false);
    expect(options.acceptsContentType('image/jpeg')).toBe(true);

    state.fetchExternal.mockResolvedValueOnce({ body: Buffer.from('<html>not an image</html>') });
    await expect(loadMarkdownCoverImage('https://a.test/page')).resolves.toBeNull();

    const huge = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(huge);
    huge.write('IHDR', 12, 'latin1');
    huge.writeUInt32BE(20_000, 16);
    huge.writeUInt32BE(20_000, 20);
    state.fetchExternal.mockResolvedValueOnce({ body: huge });
    await expect(loadMarkdownCoverImage('https://a.test/bomb.png')).resolves.toBeNull();

    // Within the side limit but far more pixels than a 400px cover needs.
    huge.writeUInt32BE(5_000, 16);
    huge.writeUInt32BE(4_000, 20);
    state.fetchExternal.mockResolvedValueOnce({ body: huge });
    await expect(loadMarkdownCoverImage('https://a.test/large.png')).resolves.toBeNull();
  });

  test('refuses an oversized embedded image before decoding it', async () => {
    const decode = vi.spyOn(Buffer, 'from');
    try {
      await expect(loadMarkdownCoverImage(`data:image/png;base64,${'A'.repeat(12 * 1024 * 1024)}`)).resolves.toBeNull();
      expect(decode.mock.calls.some((args: unknown[]) => args[1] === 'base64')).toBe(false);
    } finally {
      decode.mockRestore();
    }
  });
});
