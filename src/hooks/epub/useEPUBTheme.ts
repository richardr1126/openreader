import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { Contents, Rendition } from 'epubjs';
import { DEFAULT_TYPOGRAPHY, READER_FONT_FAMILIES, type ReaderTypography } from '@/lib/shared/reader-appearance';

const TRANSPARENT = 'rgba(0, 0, 0, 0)';

function canvasColor(doc: Document): string {
  const probe = doc.createElement('div');
  probe.style.background = 'Canvas';
  doc.body.appendChild(probe);
  const color = (doc.defaultView ?? window).getComputedStyle(probe).backgroundColor;
  probe.remove();
  return color;
}

/**
 * The colour a rendered section paints behind its text, or null when the frame
 * is see-through. A frame with no background whose colour scheme differs from
 * the app's is painted with its own opaque canvas (white for a light book).
 */
function sectionPageColor(doc: Document): string | null {
  const view = doc.defaultView;
  if (!view || !doc.body) return null;
  for (const element of [doc.documentElement, doc.body]) {
    const color = view.getComputedStyle(element).backgroundColor;
    if (color && color !== TRANSPARENT && color !== 'transparent') return color;
  }
  const own = canvasColor(doc);
  return own === canvasColor(document) ? null : own;
}

export const useEPUBTheme = (epubTheme: boolean, rendition: Rendition | undefined, typography: ReaderTypography = DEFAULT_TYPOGRAPHY, onReflow?: () => void) => {
  const typographyKey = JSON.stringify(typography);
  const reflow = useEffectEvent(() => onReflow?.());
  const applyToDocument = useCallback((doc: Document) => {
    const value = JSON.parse(typographyKey) as ReaderTypography;
    const colors = getComputedStyle(document.documentElement);
    const rules: string[] = [];
    if (epubTheme) rules.push(`body {color:${colors.getPropertyValue('--foreground')} !important;background:${colors.getPropertyValue('--base')} !important;}`);
    if (value.fontFamily !== 'default') rules.push(`body, body * {font-family:${READER_FONT_FAMILIES[value.fontFamily]} !important;}`);
    if (value.sizePercent !== 100) rules.push(`html {font-size:${value.sizePercent}% !important;} body {font-size:1rem !important;}`);
    if (value.lineMultiplier !== 1.5) rules.push(`body, p, li {line-height:${value.lineMultiplier} !important;}`);
    if (value.paragraphSpacing !== 1) rules.push(`p {margin-block:${value.paragraphSpacing}em !important;}`);
    if (value.letterSpacing !== 0) rules.push(`body, p, li {letter-spacing:${value.letterSpacing}em !important;}`);
    if (value.alignment !== 'default') rules.push(`body, p {text-align:${value.alignment} !important;}`);
    let style = doc.getElementById('openreader-appearance');
    if (!style) { style = doc.createElement('style'); style.id = 'openreader-appearance'; doc.head.appendChild(style); }
    // Replacing one owned sheet restores publisher rules on reset.
    if (style.textContent !== rules.join('\n')) style.textContent = rules.join('\n');
  }, [epubTheme, typographyKey]);
  // What the book's page paints, so space around the frame can match it.
  const [pageColor, setPageColor] = useState<string | null>(null);
  const updateTheme = useCallback(() => {
    if (!rendition?.book?.isOpen) return;
    for (const contents of rendition.getContents() as unknown as Contents[]) applyToDocument(contents.document);
  }, [rendition, applyToDocument]);
  const readPageColor = useCallback(() => {
    if (!rendition?.book?.isOpen) return;
    const [first] = rendition.getContents() as unknown as Contents[];
    if (first) setPageColor(sectionPageColor(first.document));
  }, [rendition]);

  useEffect(() => {
    if (!rendition) return;
    // Apply before the initial section is measured, including sections opened
    // after a page turn. Rendered is retained for already mounted contents.
    const prepare = (contents: Contents) => applyToDocument(contents.document);
    rendition.hooks.content.register(prepare);
    const refresh = () => { updateTheme(); readPageColor(); };
    rendition.on('rendered', refresh);
    updateTheme();
    const frame = requestAnimationFrame(readPageColor);
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => {
      rendition.hooks.content.deregister(prepare);
      rendition.off('rendered', refresh);
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [rendition, applyToDocument, updateTheme, readPageColor]);

  const previous = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!rendition || previous.current === typographyKey) return;
    const hadValue = previous.current !== undefined;
    previous.current = typographyKey;
    if (!hadValue) return;
    // Reuse the placement owner after metrics change; keep the audio cursor.
    const frame = requestAnimationFrame(() => reflow());
    return () => cancelAnimationFrame(frame);
  }, [rendition, typographyKey]);
  return { updateTheme, pageColor };
};
