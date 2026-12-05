import { extractPage } from './capture-model.js';

const api = globalThis.browser ?? globalThis.chrome;
if (!globalThis.__openReaderCaptureListener) {
  globalThis.__openReaderCaptureListener = true;
  api.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== api.runtime.id || message?.type !== 'openreader.capture') return;
    try {
      const selection = window.getSelection()?.toString() ?? '';
      reply({ value: extractPage(document, window.location.href, selection, message.article !== false) });
    } catch (error) {
      reply({ error: error.message });
    }
  });
}
