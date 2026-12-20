import { createCanvas } from '@napi-rs/canvas';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ fetchExternal: vi.fn() }));
vi.mock('@openreader/runtime-config/external-fetch', () => ({ fetchExternal: state.fetchExternal }));

const { coverFit, imageHeader, loadMarkdownCoverImage, markdownImages, renderMarkdownImageCover } = await import('../../packages/compute-worker/src/jobs/document-preview-image');

function picture(width: number, height: number, mime: 'image/png' | 'image/jpeg' | 'image/webp'): Buffer {
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').fillRect(0, 0, width, height);
  return mime === 'image/png' ? canvas.toBuffer('image/png') : mime === 'image/jpeg' ? canvas.toBuffer('image/jpeg') : canvas.toBuffer('image/webp');
}

describe('Markdown cover image', () => {
  beforeEach(() => { state.fetchExternal.mockReset(); });

  const sources = (text: string) => markdownImages(text).map((image) => image.src);

  test('finds every image in order, whichever way it is written', () => {
    expect(sources('Intro\n\n<img alt="a" src="https://a.test/html.png">\n\n![b](https://a.test/md.png "t")\n\n![c][art]\n\n[art]: https://a.test/ref.jpg "Art"'))
      .toEqual(['https://a.test/html.png', 'https://a.test/md.png', 'https://a.test/ref.jpg']);
    expect(sources('[![linked](<https://a.test/one.png>)](https://a.test)\n\n![again](https://a.test/one.png)')).toEqual(['https://a.test/one.png']);
    expect(sources('No pictures, only a [link](https://a.test).')).toEqual([]);
    expect(sources(`${'Long opening. '.repeat(3000)}\n\n![late](https://a.test/late.png)`)).toEqual([]);
  });

  test('reads an image as the extension saves it: escaped description and encoded address', () => {
    expect(markdownImages('![Figure \\[1\\] of 2](https://cdn.test/a.jpg?w=1200&amp;q=75&amp;sig=x)')).toEqual([
      { alt: 'Figure [1] of 2', src: 'https://cdn.test/a.jpg?w=1200&q=75&sig=x' },
    ]);
    expect(sources('<img src="https://cdn.test/b.jpg?w=1&amp;h=2">')).toEqual(['https://cdn.test/b.jpg?w=1&h=2']);
    expect(sources('![map](https://cdn.test/Map_(2020).jpg)')).toEqual(['https://cdn.test/Map_(2020).jpg']);
  });

  test('finds a reference by its label, whatever its case or spacing, taking the first definition', () => {
    expect(sources('![Art][My  Label]\n\n[my label]: <https://a.test/first.png>\n[MY LABEL]: https://a.test/second.png')).toEqual(['https://a.test/first.png']);
  });

  test('finds an image that starts anywhere in the opening, and none that starts after it', () => {
    const src = 'https://a.test/edge.png';
    const alt = 'a'.repeat(900);
    for (const image of [`![${alt}](<${src}>)`, `![${alt}](${src})`, `<img alt="${alt}" src="${src}">`, `![${alt}][edge]\n\n[edge]: ${src}`]) {
      for (const inside of [1, 2, 905, 912, 925]) {
        expect(sources(`${'x'.repeat(32 * 1024 - inside)}${image}`)).toEqual([src]);
      }
      expect(sources(`${'x'.repeat(32 * 1024)}${image}`)).toEqual([]);
    }
    expect(sources(`${'x'.repeat(32 * 1024 - '![cover](<'.length)}![cover](<${src}>)`)).toEqual([src]);
  });

  test('reads an image after one that never closes, and one set off by a long gap', () => {
    const hero = 'https://a.test/hero.png';
    expect(sources(`![broken](<oops ![cover](${hero})`)).toEqual([hero]);
    expect(sources(`<img src="oops ![cover](${hero})`)).toEqual([hero]);
    expect(sources(`<img src="broken"\n\n![cover](${hero})`)).toEqual(['broken', hero]);
    expect(sources(`<img src="broken" ![cover](<${hero}>)`)).toEqual(['broken', hero]);
    expect(markdownImages(`<img src="${hero}" alt="author" data-meta="${'x'.repeat(2000)}">`)).toEqual([{ src: hero, alt: 'author' }]);
    expect(sources(`![cover](${' '.repeat(50_000)}${hero})`)).toEqual([hero]);
  });

  test('stays quick on a document made to be slow', () => {
    const long = 'x'.repeat(2_000_000);
    const started = performance.now();
    expect(sources(`${'![][a] '.repeat(4000)}\n\n[a]: data:image/png;base64,${long}`)).toHaveLength(1);
    expect(sources('![](<'.repeat(6000) + long)).toEqual([]);
    expect(sources('<img src="'.repeat(3000) + long)).toHaveLength(1);
    expect(sources(`${Array.from({ length: 4000 }, (_, i) => `![][${i}]`).join('')}\n${long}`)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  test('reads an embedded image whole, however long its address', () => {
    const data = `data:image/png;base64,${'A'.repeat(200_000)}`;
    for (const image of [`![cover](${data})`, `![cover](<${data}>)`, `<img alt="cover" src="${data}">`]) {
      expect(sources(`# Title\n\n${image}\n\nText.`)).toEqual([data]);
    }
    expect(sources(`![cover](<${data}\n\nNever closed.`)).toEqual([]);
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

  describe('choosing the cover', () => {
    const size = async (bytes: Buffer) => { const { width, height } = imageHeader(bytes)!; return `${width}x${height}`; };
    const serve = (images: Record<string, Buffer | Error>) => state.fetchExternal.mockImplementation(async (src: string) => {
      const image = images[src];
      if (image instanceof Error) throw image;
      return { body: image };
    });

    test('passes over the author photo and logo for the article image', async () => {
      serve({
        'https://a.test/logo.png': picture(400, 200, 'image/png'),
        'https://a.test/author_jane.png?w=80': picture(80, 80, 'image/png'),
        'https://a.test/authors/jane.jpg': picture(600, 600, 'image/jpeg'),
        'https://a.test/hero.jpg': picture(1200, 700, 'image/jpeg'),
      });
      const text = '![](https://a.test/logo.png)\n![](https://a.test/author_jane.png?w=80)\n![Jane](https://a.test/authors/jane.jpg)\n\nText\n\n![](https://a.test/hero.jpg)';
      await expect(renderMarkdownImageCover(text, size)).resolves.toMatchObject({ cover: '1200x700' });
    });

    test('keeps the text page when the only image is the author, but uses a lone logo', async () => {
      serve({ 'https://a.test/author.jpg': picture(600, 600, 'image/jpeg'), 'https://a.test/logo.png': picture(400, 200, 'image/png') });
      await expect(renderMarkdownImageCover('![](https://a.test/author.jpg)', size)).resolves.toMatchObject({ cover: null });
      await expect(renderMarkdownImageCover('![](https://a.test/logo.png)', size)).resolves.toMatchObject({ cover: '400x200' });
    });

    test('falls back to a later logo when the first cannot be decoded', async () => {
      serve({ 'https://a.test/logo-a.png': picture(400, 200, 'image/png'), 'https://a.test/logo-b.png': picture(500, 250, 'image/png') });
      await expect(renderMarkdownImageCover('![](https://a.test/logo-a.png)\n![](https://a.test/logo-b.png)', async (bytes) => {
        if (imageHeader(bytes)!.width === 400) throw new Error('decode');
        return size(bytes);
      })).resolves.toMatchObject({ cover: '500x250' });
    });

    test('tries the next image when one cannot be fetched or decoded, and says why without its address', async () => {
      serve({
        'https://a.test/gone.jpg': new Error('Cover image request failed (404)'),
        'https://a.test/dns.jpg': Object.assign(new Error('getaddrinfo ENOTFOUND a.test'), { code: 'ENOTFOUND' }),
        'https://a.test/broken.jpg': picture(900, 500, 'image/jpeg'),
        'https://a.test/fine.jpg': picture(800, 500, 'image/jpeg'),
      });
      const text = ['gone', 'dns', 'broken', 'fine'].map((name) => `![](https://a.test/${name}.jpg)`).join('\n');
      const result = await renderMarkdownImageCover(text, async (bytes) => {
        if (imageHeader(bytes)!.width === 900) throw new Error('decode');
        return size(bytes);
      });
      expect(result).toEqual({ cover: '800x500', skipped: ['Cover image request failed (404)', 'ENOTFOUND', 'could not be decoded'] });
      expect(result.skipped.join()).not.toContain('a.test');
    });

    test('gets a format it can read from a host that picks one by the Accept header\'s names', async () => {
      const avif = Buffer.from('\0\0\0\x20ftypavif\0\0\0\0', 'latin1');
      state.fetchExternal.mockImplementation(async (_src: string, options: { accept: string }) => (
        { body: options.accept.includes('image/avif') ? avif : picture(800, 500, 'image/webp') }
      ));
      await expect(renderMarkdownImageCover('![](https://cdn.test/f_auto/photo)', size)).resolves.toMatchObject({ cover: '800x500' });
    });

    test('asks once more for an image its host refuses at first, but not for a missing one', async () => {
      vi.useFakeTimers();
      try {
        const answers = (first: number) => {
          state.fetchExternal.mockReset();
          state.fetchExternal.mockRejectedValueOnce(new Error(`Cover image request failed (${first})`)).mockResolvedValue({ body: picture(1200, 700, 'image/jpeg') });
        };
        const cover = async () => {
          const result = renderMarkdownImageCover('![](https://a.test/hero.jpg)', size);
          await vi.runAllTimersAsync();
          return result;
        };
        answers(403);
        await expect(cover()).resolves.toEqual({ cover: '1200x700', skipped: [] });
        answers(404);
        await expect(cover()).resolves.toEqual({ cover: null, skipped: ['Cover image request failed (404)'] });
        expect(state.fetchExternal).toHaveBeenCalledOnce();
        state.fetchExternal.mockReset().mockRejectedValue(new Error('Cover image request failed (403)'));
        await expect(cover()).resolves.toMatchObject({ cover: null });
        expect(state.fetchExternal).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    test('judges size and shape', () => {
      const image = { src: 'https://a.test/photo.jpg', alt: '' };
      expect(coverFit(image, { width: 1200, height: 630 })).toBe('good');
      expect(coverFit(image, { width: 600, height: 900 })).toBe('good');
      expect(coverFit(image, { width: 300, height: 300 })).toBe('weak');
      expect(coverFit(image, { width: 400, height: 225 })).toBe('weak');
      expect(coverFit(image, { width: 200, height: 200 })).toBe('unfit');
      expect(coverFit(image, { width: 1200, height: 130 })).toBe('unfit');
      expect(coverFit({ ...image, src: 'https://a.test/authority-report.jpg' }, { width: 1200, height: 630 })).toBe('good');
    });
  });
});
