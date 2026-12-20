import { getResolvedRuntimeConfigForRsc } from '@/lib/server/runtime-config-rsc';
import type { ReaderDemo } from './reader-demo-timeline';
import wizardOfOzTimeline from './wizard-of-oz.timeline.json';

export const WIZARD_OF_OZ_DEMO: ReaderDemo = {
  audioSrc: '/demo/wizard-of-oz.mp3',
  fileName: 'wizard-of-oz.epub',
  chapter: 'Chapter 1 · The Cyclone',
  voiceLabel: 'English · Gemini · Kore · 1.5×',
  ...wizardOfOzTimeline,
};

export const FORMATS = ['EPUB', 'PDF', 'TXT', 'MD', 'DOCX'] as const;

export const PROVIDERS = ['Kokoro', 'KittenTTS', 'Orpheus', 'Supertonic', 'OpenAI', 'Fish Audio', 'OpenRouter', 'Replicate', 'Google AI Studio'] as const;

export const STEPS = [
  {
    title: 'Upload a document',
    body: 'Drop an EPUB, PDF, TXT, Markdown, or DOCX into your library, or import one straight from the server. It stays organized for every session after.',
  },
  {
    title: 'Pick a voice',
    body: 'Kokoro runs built in with no API key. Or use OpenAI, Fish Audio, OpenRouter, Replicate, Google AI Studio, or your own speech server, and narrate in your own recorded voice.',
  },
  {
    title: 'Read, listen, export',
    body: 'Follow word-level highlighting on the original page as it plays, resume on any device, and export an audiobook for the road.',
  },
] as const;

export const FEATURES = [
  {
    key: 'formats',
    kicker: 'Formats',
    title: 'Native EPUB and PDF, kept intact',
    body: 'Your file renders in a built-in EPUB and PDF reader, never flattened to plain text. Layout-aware parsing (PP-DocLayoutV3, ONNX) follows the true reading order, even in dense multi-column PDFs.',
  },
  {
    key: 'alignment',
    kicker: 'Alignment',
    title: 'Word-by-word timing',
    body: 'Kokoro’s own phoneme timings, or Whisper alignment for every other voice, map each spoken word back to the page, so the highlight tracks speech precisely.',
  },
  {
    key: 'languages',
    kicker: 'Voices',
    title: 'Any language, even your own voice',
    body: 'Pick a document language for language-aware narration and voices, or record a short sample and listen in your own voice.',
  },
  {
    key: 'export',
    kicker: 'Export',
    title: 'Audiobook output',
    body: 'Render m4b and mp3 files with resumable processing, ready for any offline player you already use.',
  },
  {
    key: 'sync',
    kicker: 'Sync',
    title: 'Progress that follows you',
    body: 'Your place, highlights, and per-book settings follow your account across sessions and devices.',
  },
  {
    key: 'apps',
    kicker: 'Connected apps',
    title: 'Works with your AI assistant',
    body: 'A built-in MCP server and REST API let the apps you approve add documents, read along, and make audiobooks, with scoped sign-in and no keys to copy.',
  },
] as const;

export const QUICK_START = [
  { kind: 'comment', text: '# run the maintained Compose example' },
  { kind: 'command', text: 'git clone https://github.com/richardr1126/openreader.git' },
  { kind: 'command', text: 'cd openreader' },
  { kind: 'comment', text: '# add first-admin credentials to .env' },
  { kind: 'command', text: 'docker compose -f examples/docker/compose.yml up -d' },
  { kind: 'comment', text: '# open the reading room' },
  { kind: 'command', text: 'open localhost:3003' },
] as const;

export async function getLandingConfig() {
  const runtimeConfig = await getResolvedRuntimeConfigForRsc();
  const isOfficial = process.env.RICHARDRDEV_PRODUCTION?.trim().toLowerCase() === 'true';
  return {
    canSignUp: runtimeConfig.signupPolicy !== 'closed',
    isOfficial,
    instanceBadge: isOfficial ? 'Official OpenReader instance' : 'Open-source document reader',
  };
}
