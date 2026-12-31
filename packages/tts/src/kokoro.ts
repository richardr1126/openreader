/**
 * Kokoro Utilities
 *
 * Utilities for handling Kokoro multi-voice syntax.
 */

/**
 * Parses a Kokoro voice string into individual voice names
 * Strips weights like "af_heart(0.5)" -> "af_heart"
 * 
 * @param voiceString - Voice string to parse (e.g., "af_heart(0.5)+bf_emma(0.5)")
 * @returns Array of voice names without weights
 */
export const parseKokoroVoiceNames = (voiceString: string): string[] =>
  voiceString
    .split('+')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => s.replace(/\([^)]*\)/g, '').trim());

/**
 * Builds a Kokoro voice string from an array of voice names
 * Automatically calculates equal weights for multiple voices
 * 
 * @param names - Array of voice names
 * @returns Formatted voice string with weights or single voice name
 */
export const buildKokoroVoiceString = (names: string[]): string => {
  const n = names.length;
  if (n === 0) return '';
  if (n === 1) return names[0];
  
  const weight = 1 / n;
  const weightString = weight.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  return names.map(name => `${name}(${weightString})`).join('+');
};

/**
 * Checks if a model name is a Kokoro model
 * 
 * @param modelName - TTS model name
 * @returns True if the model is a Kokoro model
 */
export const isKokoroModel = (modelName: string | undefined): boolean => {
  return (modelName || '').toLowerCase().includes('kokoro');
};

/**
 * Determines the maximum number of voices allowed for a provider/model combination
 * 
 * @param provider - TTS provider name
 * @param model - TTS model name
 * @returns Maximum number of voices (Infinity for unlimited)
 */
export const getMaxVoicesForProvider = (provider: TtsProviderId, model: string): number => {
  if (!isKokoroModel(model)) return 1;
  
  // Replicate Kokoro does not support multiple voices.
  // Replicate must always stay single-voice, even for Kokoro models.
  if (provider === 'replicate') return 1;
  // TrustedRouter takes one listed voice per request.
  if (provider === 'trustedrouter') return 1;
  
  // Other providers with Kokoro support unlimited voices
  return Infinity;
};
import type { TtsProviderId } from './provider-catalog';

export interface VoiceWeight {
  voice: string;
  weight: number;
}

/**
 * Kokoro-FastAPI's blend syntax: `af_heart`, `af_heart+bf_emma`, or with
 * weights, `af_heart(0.7)+bf_emma(0.3)`. Weights are normalized.
 */
export function parseLocalKokoroVoiceBlend(spec: string, hasVoice: (voice: string) => boolean): VoiceWeight[] {
  const parts = spec.split('+').map((part) => part.trim()).filter(Boolean);
  const voices = parts.map((part) => {
    const match = /^([a-z]{2}_[a-z0-9]+)(?:\(\s*([0-9]*\.?[0-9]+)\s*\))?$/i.exec(part);
    if (!match) throw new Error(`Local Kokoro cannot read the voice "${part}"`);
    const voice = match[1]!.toLowerCase();
    if (!hasVoice(voice)) throw new Error(`Local Kokoro has no voice "${voice}"`);
    return { voice, weight: match[2] === undefined ? 1 : Number(match[2]) };
  });
  if (voices.length === 0) throw new Error('Local Kokoro needs a voice');
  const total = voices.reduce((sum, entry) => sum + entry.weight, 0);
  if (!(total > 0) || !Number.isFinite(total)) throw new Error('Local Kokoro voice weights must add up to more than zero');
  return voices.map((entry) => ({ voice: entry.voice, weight: entry.weight / total }));
}
