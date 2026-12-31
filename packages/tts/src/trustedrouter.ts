import { readPublicMetadata } from './openrouter';

/** Public speech metadata and request policy. No credentials belong here. */
export const TRUSTEDROUTER_BASE_URL = 'https://api.trustedrouter.com/v1';
export const TRUSTEDROUTER_DEFAULT_MODEL = 'x-ai/grok-voice-tts-1.0';
export const TRUSTEDROUTER_DEFAULT_VOICES = ['eve', 'ara', 'rex', 'sal', 'leo'] as const;
export const TRUSTEDROUTER_MAX_SPEED = 1.5;

export interface TrustedRouterSpeechModel {
  id: string;
  name: string;
  supportedVoices: string[] | null;
  /** Response formats the model accepts; empty when the catalog does not say. */
  formats: string[];
  maxInputCharacters: number | null;
  speed: { min: number; max: number } | null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function strings(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry !== '') : null;
}

export function parseTrustedRouterModels(body: unknown): TrustedRouterSpeechModel[] {
  const { data } = record(body);
  if (!Array.isArray(data)) throw new Error('TrustedRouter returned an invalid speech catalog');
  return data.flatMap((value) => {
    const entry = record(value);
    if (typeof entry.id !== 'string' || !entry.id
      || !strings(record(entry.architecture).output_modalities)?.includes('speech')) return [];
    const speech = record(record(entry.trustedrouter).speech);
    const { min, max } = record(speech.speed);
    const limit = speech.max_input_characters;
    return [{
      id: entry.id,
      name: typeof entry.name === 'string' && entry.name ? entry.name : entry.id,
      supportedVoices: strings(entry.supported_voices),
      formats: strings(speech.response_formats) ?? [],
      maxInputCharacters: typeof limit === 'number' && Number.isInteger(limit) && limit > 1 ? limit : null,
      speed: typeof min === 'number' && typeof max === 'number' && min < max ? { min, max } : null,
    }];
  });
}

/** Only xAI's voices take a native speed; the catalog holds the exact range. */
export function trustedRouterSupportsSpeed(model: string): boolean {
  return model.startsWith('x-ai/');
}

/**
 * What to put on the wire for a model. TrustedRouter rejects a response format,
 * speed or text length the model does not list instead of ignoring it.
 */
export function trustedRouterSpeechPolicy(model: TrustedRouterSpeechModel | undefined) {
  const formats = model?.formats ?? [];
  return {
    format: (['mp3', 'wav', 'pcm'] as const).find((format) => formats.includes(format)) ?? 'mp3' as const,
    // One less than the model takes: the splitter keeps a space that ends a piece.
    splitAt: Math.min(1000, (model?.maxInputCharacters ?? 1001) - 1),
    speed: model && trustedRouterSupportsSpeed(model.id) ? model.speed : null,
    voice: model?.supportedVoices?.[0],
  };
}

/** Bounded public metadata cache; credentials and execution config never enter it. */
let catalog: { expires: number; models: TrustedRouterSpeechModel[] } | undefined;
export async function fetchTrustedRouterModels(signal?: AbortSignal): Promise<TrustedRouterSpeechModel[]> {
  if (catalog && catalog.expires > Date.now()) return catalog.models;
  const response = await fetch(`${TRUSTEDROUTER_BASE_URL}/models?output_modalities=speech`, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`TrustedRouter catalog returned HTTP ${response.status}`);
  const models = parseTrustedRouterModels(JSON.parse(await readPublicMetadata(response, 'TrustedRouter')));
  catalog = { models, expires: Date.now() + 5 * 60_000 };
  return models;
}
