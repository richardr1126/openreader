import { clearRangeHighlight, paintRangeHighlights } from '../../../src/lib/client/highlight-range-painter.ts';
import { readArticlePlaybackSource } from './article-playback-source.js';
import { mapDocumentPlanToArticle } from './article-document-map.js';

const browser = globalThis.browser ?? globalThis.chrome;
const segmentLabel = 'openreader-canonical-segment';
const wordLabel = 'openreader-canonical-word';
let active;

function currentArticle() {
  return globalThis.CSS?.highlights && globalThis.Highlight ? readArticlePlaybackSource(document) : null;
}

function removePlayer() {
  if (!active) return;
  active.observers.abort();
  active.frame.remove();
  clearRangeHighlight(document, segmentLabel);
  clearRangeHighlight(document, wordLabel);
  active = null;
}

function mount(id, launch, article) {
  removePlayer();
  const frame = document.createElement('iframe');
  frame.title = 'OpenReader on-page player';
  frame.allow = 'autoplay';
  frame.referrerPolicy = 'no-referrer';
  frame.src = browser.runtime.getURL('article-player.html') + '#' + encodeURIComponent(launch);
  frame.style.cssText = 'border:0;position:fixed;bottom:12px;left:50%;transform:translateX(-50%);z-index:2147483646;width:min(570px,calc(100vw - 24px));height:68px;color-scheme:light dark;';
  const observers = new AbortController();
  const player = { id, frame, article, observers, map: null, range: null, segmentOrdinal: null, segmentRanges: [], following: true, followRevision: 0 };
  active = player;
  const stopFollowing = () => {
    if (!player.following) return;
    setFollowing(player, false);
    void browser.runtime.sendMessage({
      action: 'articleNavigationChanged', id: player.id, revision: player.followRevision,
    }).catch(() => {});
  };
  for (const event of ['wheel', 'touchmove']) {
    window.addEventListener(event, stopFollowing, { passive: true, signal: observers.signal });
  }
  window.addEventListener('keydown', event => {
    if (['PageDown', 'PageUp', 'Home', 'End', 'ArrowDown', 'ArrowUp'].includes(event.key)) stopFollowing();
  }, { signal: observers.signal });
  window.addEventListener('pagehide', removePlayer, { once: true, signal: observers.signal });
  document.body.append(frame);
}

function setFollowing(player, enabled) {
  if (player.following !== enabled) {
    player.following = enabled;
    player.followRevision++;
  }
  if (enabled) jump(player);
  return { following: player.following, revision: player.followRevision };
}

function jump(player) {
  if (!player.range) return false;
  const box = player.range.getBoundingClientRect();
  window.scrollTo({ top: window.scrollY + box.top - Math.max(60, innerHeight * .25), behavior: 'instant' });
  return true;
}

if (!globalThis.__openReaderCanonicalPage) {
  globalThis.__openReaderCanonicalPage = true;
  browser.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== browser.runtime.id || !message?.type?.startsWith('openreader.document.')) return;
    if (message.type === 'openreader.document.probe') {
      const article = currentArticle();
      reply({ supported: Boolean(article),
        ...(article && message.includeArticle ? { capture: { url: window.location.href, title: article.title,
          article: article.markdown, language: article.language } } : {}) });
      return;
    }
    if (message.type === 'openreader.document.mount') {
      const article = currentArticle();
      if (article) mount(message.id, message.launch, article);
      reply({ supported: Boolean(article) });
      return;
    }
    const player = active;
    if (!player || message.id !== player.id) return;
    if (message.type === 'openreader.document.status') {
      reply({ active: true, title: player.article.title });
    } else if (message.type === 'openreader.document.map') {
      player.map = mapDocumentPlanToArticle(player.article, message.segments);
      player.segmentOrdinal = null;
      reply({ firstOrdinal: player.map.firstOrdinal, lastOrdinal: player.map.lastOrdinal, covered: player.map.covered });
    } else if (message.type === 'openreader.document.word') {
      const { word, ordinal } = message;
      if (player.segmentOrdinal !== ordinal) {
        player.segmentOrdinal = ordinal;
        player.segmentRanges = player.map?.rangesForSegment(ordinal) ?? [];
        if (player.segmentRanges.length) paintRangeHighlights(document, segmentLabel, player.segmentRanges, null, 1);
        else clearRangeHighlight(document, segmentLabel);
      }
      const wordRange = word && word.ordinal === ordinal && player.map?.rangeForWord(ordinal, word.start, word.end);
      if (wordRange) paintRangeHighlights(document, wordLabel, [wordRange], null, 2);
      else clearRangeHighlight(document, wordLabel);
      player.range = wordRange || player.segmentRanges[0];
      if (player.range) {
        const bounds = player.range.getBoundingClientRect();
        if (player.following && (bounds.top < 55 || bounds.bottom > innerHeight * .75)) jump(player);
      }
      reply({ matched: Boolean(player.range), following: player.following, revision: player.followRevision });
    } else if (message.type === 'openreader.document.panel') {
      // Only two fixed sizes; the article never receives worker or timing data.
      if (Number.isSafeInteger(message.revision) && message.revision > (player.panelRevision ?? 0)) {
        player.panelRevision = message.revision;
        player.frame.style.height = message.expanded === true ? '216px' : '68px';
      }
      reply({ resized: true });
    } else if (message.type === 'openreader.document.follow') {
      reply(setFollowing(player, message.enabled === true));
    } else if (message.type === 'openreader.document.close' || message.type === 'openreader.document.stop') {
      removePlayer();
      reply({ closed: true });
    }
  });
}
