import { describe, expect, test } from 'vitest';

import {
  isRetiredReplicateModel,
  getDefaultVoices,
  providerSupportsCustomModel,
  resolveProviderModels,
  supportsNativeModelSpeed,
  supportsTtsInstructions,
} from '@openreader/tts/provider-catalog';
import { resolveProviderDefaults, resolveTtsModelForProvider } from '@openreader/tts/provider-policy';
import {
  resolveReplicateLanguageInput,
  resolveReplicateLanguageInputKey,
  resolveReplicateVoiceInputKey,
  resolveVoices,
} from '@openreader/tts/voice-resolution';
import { applyConfigPatch, applyConfigUpdate, getVoicePreferenceKey } from '../../src/lib/client/config/updates';

describe('tts provider catalog', () => {
  test('retires hosted Kokoro and defaults new Replicate setups to Gemini', () => {
    const models = resolveProviderModels('replicate').map((model) => model.id);
    expect(models[0]).toBe('google/gemini-3.1-flash-tts');
    expect(models.some((model) => model.includes('alphanumericuser'))).toBe(false);
    expect(resolveProviderDefaults({ providerRef: 'replicate' })).toMatchObject({
      defaultModel: 'google/gemini-3.1-flash-tts', defaultVoice: 'Zephyr',
    });
    for (const model of ['alphanumericuser/kokoro-82m', 'alphanumericuser/kokoro-82m:old-version']) {
      expect(isRetiredReplicateModel(model)).toBe(true);
      expect(getDefaultVoices('replicate', model)).toEqual([]);
    }
    expect(getDefaultVoices('kokoro-local', 'kokoro-82m')).toContain('af_heart');
  });
  test('resolves provider models with fixed Google AI Studio catalog', () => {
    expect(resolveProviderModels('openai').map((model) => model.id)).toEqual([
      'tts-1',
      'tts-1-hd',
      'gpt-4o-mini-tts',
    ]);

    expect(resolveProviderModels('google-ai-studio').map((model) => model.id)).toEqual([
      'gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts',
    ]);
  });

  test('resolves default voices and instruction support unchanged', () => {
    expect(getDefaultVoices('openai', 'gpt-4o-mini-tts')).toContain('sage');
    expect(getDefaultVoices('custom-openai', 'kokoro')).toContain('af_sarah');
    // Non-kokoro custom-openai models fall back to the canonical OpenAI six.
    expect(getDefaultVoices('custom-openai', 'supertonic-3')).toEqual(['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer']);
    expect(supportsTtsInstructions('gpt-4o-mini-tts')).toBe(true);
    expect(supportsTtsInstructions('tts-1')).toBe(false);
    expect(providerSupportsCustomModel('openai')).toBe(false);
    expect(providerSupportsCustomModel('google-ai-studio')).toBe(false);
  });

  test('uses blocklist semantics for Replicate native speed support', () => {
    expect(supportsNativeModelSpeed('replicate', 'minimax/speech-2.8-turbo')).toBe(true);
    expect(supportsNativeModelSpeed('replicate', 'acme/runtime-speed-model')).toBe(true);
    expect(supportsNativeModelSpeed('replicate', 'google/gemini-3.1-flash-tts')).toBe(false);
    expect(supportsNativeModelSpeed('replicate', 'qwen/qwen3-tts')).toBe(false);
  });

  test('offers the renamed Inworld model and retains voices for saved old IDs', () => {
    const models = resolveProviderModels('replicate').map((model) => model.id);
    expect(models).toContain('inworld/realtime-tts-1.5-mini');
    expect(models).not.toContain('inworld/tts-1.5-mini');
    for (const model of ['inworld/tts-1.5-mini', 'inworld/realtime-tts-1.5-mini']) {
      expect(getDefaultVoices('replicate', model)).toEqual(['Ashley', 'Dennis', 'Alex', 'Darlene']);
    }
  });

  test('keeps a real default-openai provider over the admin default', () => {
    const sharedProviders = [
      { slug: 'gemini-31-flash-tts', providerType: 'replicate' as const, defaultModel: 'google/gemini-3.1-flash-tts', defaultInstructions: null },
      { slug: 'default-openai', providerType: 'custom-openai' as const, defaultModel: 'supertonic-3', defaultInstructions: null },
    ];
    // The env-seeded provider is selectable; choosing it must not read back as the admin default.
    expect(resolveProviderDefaults({
      providerRef: 'default-openai',
      sharedProviders,
      fallbackProviderRef: 'gemini-31-flash-tts',
    })).toMatchObject({ providerRef: 'default-openai', defaultModel: 'supertonic-3' });
    // Without such a provider, the legacy sentinel still means "use the default".
    expect(resolveProviderDefaults({
      providerRef: 'default-openai',
      sharedProviders: sharedProviders.slice(0, 1),
      fallbackProviderRef: 'gemini-31-flash-tts',
    }).providerRef).toBe('gemini-31-flash-tts');
  });

  test('resolveProviderDefaults keeps runtime/admin default provider ref when valid', () => {
    const defaults = resolveProviderDefaults({
      providerRef: 'default-openai',
      providerType: 'unknown',
    });
    expect(defaults.providerRef).toBe('default-openai');
    expect(defaults.providerType).toBe('unknown');
  });

  test('resolves shared-provider default model as authoritative', () => {
    const defaults = resolveProviderDefaults({
      providerRef: 'shared-replicate',
      providerType: 'unknown',
      fallbackProviderRef: 'shared-replicate',
      sharedProviders: [
        {
          slug: 'shared-replicate',
          providerType: 'replicate',
          defaultModel: 'google/gemini-3.1-flash-tts',
          defaultInstructions: 'Narrate warmly',
        },
      ],
    });
    expect(defaults.providerRef).toBe('shared-replicate');
    expect(defaults.providerType).toBe('replicate');
    expect(defaults.defaultModel).toBe('google/gemini-3.1-flash-tts');
    expect(defaults.defaultInstructions).toBe('Narrate warmly');
  });

  test('resolveTtsModelForProvider enforces shared default model when showAllProviderModels is false', () => {
    const resolved = resolveTtsModelForProvider({
      providerRef: 'shared-replicate',
      providerType: 'unknown',
      model: 'acme/custom-model',
      showAllProviderModels: false,
      sharedProviders: [
        {
          slug: 'shared-replicate',
          providerType: 'replicate',
          defaultModel: 'google/gemini-3.1-flash-tts',
          defaultInstructions: null,
        },
      ],
    });
    expect(resolved).toBe('google/gemini-3.1-flash-tts');
  });

  test('resolveTtsModelForProvider keeps requested model when showAllProviderModels is true', () => {
    const resolved = resolveTtsModelForProvider({
      providerRef: 'shared-replicate',
      providerType: 'unknown',
      model: 'acme/custom-model',
      showAllProviderModels: true,
      sharedProviders: [
        {
          slug: 'shared-replicate',
          providerType: 'replicate',
          defaultModel: 'google/gemini-3.1-flash-tts',
          defaultInstructions: null,
        },
      ],
    });
    expect(resolved).toBe('acme/custom-model');
  });

  test('resolveTtsModelForProvider falls back to built-in provider default model when locked', () => {
    const resolved = resolveTtsModelForProvider({
      providerRef: 'openai',
      providerType: 'openai',
      model: 'gpt-4o-mini-tts',
      showAllProviderModels: false,
    });
    expect(resolved).toBe('tts-1');
  });

  test('keeps explicit empty custom-openai voices response', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ voices: [] }),
    }) as Response;

    try {
      await expect(resolveVoices({
        provider: 'custom-openai',
        model: 'kokoro',
        apiKey: 'token',
        baseUrl: 'https://example.com',
      })).resolves.toEqual({ voices: [], status: 'listed' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.each(['/audio/voices', '/voices'])('discovers scoped custom voices at %s', async (endpoint) => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      calls.push(url.href);
      if (url.pathname !== `/v1${endpoint}`) return new Response(null, { status: 404 });
      expect(url.searchParams.get('model')).toBe('acme/selected-model');
      return Response.json({ voices: ['selected-voice'] });
    };
    try {
      await expect(resolveVoices({
        provider: 'custom-openai', model: 'acme/selected-model', baseUrl: 'https://example.com/v1/',
      })).resolves.toEqual({ voices: ['selected-voice'], status: 'listed' });
      expect(calls).toEqual([
        'https://example.com/v1/audio/voices?model=acme%2Fselected-model',
        ...(endpoint === '/voices' ? ['https://example.com/v1/voices?model=acme%2Fselected-model'] : []),
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.each([400, 422])('retries legacy custom voices unscoped after HTTP %i', async (status) => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = async (input, { headers } = {}) => {
      const url = new URL(String(input));
      calls.push(url.href);
      expect(new Headers(headers).get('Authorization')).toBe('Bearer test-token');
      if (url.searchParams.has('model')) return new Response(null, { status });
      return Response.json({ voices: ['legacy-voice'] });
    };
    try {
      await expect(resolveVoices({
        provider: 'custom-openai', model: 'acme/selected-model', baseUrl: 'https://example.com/v1/', apiKey: 'test-token',
      })).resolves.toEqual({ voices: ['legacy-voice'], status: 'listed' });
      expect(calls).toEqual([
        'https://example.com/v1/audio/voices?model=acme%2Fselected-model',
        'https://example.com/v1/audio/voices',
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.each([429, 503])('stops custom voice discovery when overloaded (HTTP %i)', async (status) => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      return new Response(null, { status });
    };
    try {
      await expect(resolveVoices({
        provider: 'custom-openai', model: 'acme/model', baseUrl: 'https://example.com/v1',
      })).resolves.toMatchObject({ status: 'unreachable' });
      expect(calls).toEqual(['https://example.com/v1/audio/voices?model=acme%2Fmodel']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.each([401, 403])('keeps normal discovery after an endpoint returns HTTP %i', async (status) => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = async (input, { headers } = {}) => {
      const url = new URL(String(input));
      calls.push(url.href);
      expect(new Headers(headers).get('Authorization')).toBe('Bearer test-token');
      if (url.pathname === '/v1/audio/voices') return new Response(null, { status });
      return Response.json({ voices: ['configured-voice'] });
    };
    try {
      await expect(resolveVoices({
        provider: 'custom-openai', model: 'acme/model', baseUrl: 'https://example.com/v1', apiKey: 'test-token',
      })).resolves.toEqual({ voices: ['configured-voice'], status: 'listed' });
      expect(calls).toEqual([
        'https://example.com/v1/audio/voices?model=acme%2Fmodel',
        'https://example.com/v1/voices?model=acme%2Fmodel',
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('uses unscoped voices without a selected model', async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      return Response.json({ voices: ['server-voice'] });
    };
    try {
      await expect(resolveVoices({
        provider: 'custom-openai', model: ' ', baseUrl: 'https://example.com/v1',
      })).resolves.toEqual({ voices: ['server-voice'], status: 'listed' });
      expect(calls).toEqual(['https://example.com/v1/audio/voices']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.each([true, false])('preserves existing endpoint and network handling (network failure: %s)', async (networkFailure) => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      calls.push(url.href);
      if (networkFailure) throw new TypeError('fetch failed');
      if (url.pathname === '/v1/styles') return Response.json({ styles: ['style-voice'] });
      return new Response(null, { status: 404 });
    };
    try {
      const result = await resolveVoices({
        provider: 'custom-openai', model: 'acme/model', baseUrl: 'https://example.com/v1',
      });
      const first = 'https://example.com/v1/audio/voices?model=acme%2Fmodel';
      if (networkFailure) {
        expect(result.status).toBe('unreachable');
        expect(calls).toEqual([first]);
      } else {
        expect(result).toEqual({ voices: ['style-voice'], status: 'listed' });
        expect(calls).toEqual([first, 'https://example.com/v1/voices?model=acme%2Fmodel', 'https://example.com/v1/styles']);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('a busy or silent provider leaves its standard voices unconfirmed', async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) }) as Response;
      await expect(resolveVoices({ provider: 'custom-openai', model: 'kokoro', apiKey: 'token', baseUrl: 'https://busy.example.com' }))
        .resolves.toMatchObject({ status: 'unreachable' });
      await expect(resolveVoices({ provider: 'replicate', model: 'acme/my-tts-model-busy', apiKey: 'r8_token' }))
        .resolves.toEqual({ voices: ['default'], status: 'unreachable' });
      globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
      await expect(resolveVoices({ provider: 'replicate', model: 'acme/my-tts-model-down', apiKey: 'r8_token' }))
        .resolves.toMatchObject({ status: 'unreachable' });
      await expect(resolveVoices({ provider: 'openrouter', model: 'openai/gpt-4o-mini-tts' }))
        .resolves.toMatchObject({ status: 'unreachable' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('fetches custom Replicate model voices from model schema', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let url = '';
    globalThis.fetch = async (input) => {
      calls += 1;
      url = String(input);
      return {
        ok: true,
        json: async () => ({
          latest_version: {
            openapi_schema: {
              components: {
                schemas: {
                  Input: {
                    type: 'object',
                    properties: {
                      voice: {
                        type: 'string',
                        enum: ['Narrator A', 'Narrator B'],
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      } as Response;
    };

    try {
      await expect(resolveVoices({
        provider: 'replicate',
        model: 'acme/my-tts-model-voices',
        apiKey: 'r8_token',
      })).resolves.toMatchObject({ voices: ['Narrator A', 'Narrator B'] });
      expect(calls).toBe(1);
      expect(url).toContain('/v1/models/acme/my-tts-model-voices');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('falls back to default voice for custom Replicate models when schema lookup fails', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      json: async () => ({}),
    }) as Response;

    try {
      await expect(resolveVoices({
        provider: 'replicate',
        model: 'acme/my-tts-model-fallback',
        apiKey: 'r8_token',
      })).resolves.toMatchObject({ voices: ['default'] });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('uses schema voices first for built-in Replicate models', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return {
        ok: true,
        json: async () => ({
          latest_version: {
            openapi_schema: {
              components: {
                schemas: {
                  Input: {
                    type: 'object',
                    properties: {
                      speaker: {
                        type: 'string',
                        enum: ['Schema Aiden', 'Schema Dylan'],
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      } as Response;
    };

    try {
      await expect(resolveVoices({
        provider: 'replicate',
        model: 'qwen/qwen3-tts',
        apiKey: 'r8_token',
      })).resolves.toMatchObject({ voices: ['Schema Aiden', 'Schema Dylan'] });
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('falls back to built-in Replicate static voices when schema has no voice enum', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return {
        ok: true,
        json: async () => ({
          latest_version: {
            openapi_schema: {
              components: {
                schemas: {
                  Input: {
                    type: 'object',
                    properties: {
                      speaker: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        }),
      } as Response;
    };

    try {
      await expect(resolveVoices({
        provider: 'replicate',
        model: 'inworld/tts-1.5-mini',
        apiKey: 'r8_token',
      })).resolves.toMatchObject({ voices: ['Ashley', 'Dennis', 'Alex', 'Darlene'] });
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('resolves Replicate custom-model voice input key and caches it', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return {
        ok: true,
        json: async () => ({
          latest_version: {
            openapi_schema: {
              components: {
                schemas: {
                  Input: {
                    type: 'object',
                    properties: {
                      voice_id: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        }),
      } as Response;
    };

    try {
      await expect(resolveReplicateVoiceInputKey({
        provider: 'replicate',
        model: 'acme/custom-voice-model',
        apiKey: 'r8_token',
      })).resolves.toBe('voice_id');

      await expect(resolveReplicateVoiceInputKey({
        provider: 'replicate',
        model: 'acme/custom-voice-model',
        apiKey: 'r8_token',
      })).resolves.toBe('voice_id');

      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('shares Replicate schema fetch between voices and voice-key resolution', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return {
        ok: true,
        json: async () => ({
          latest_version: {
            openapi_schema: {
              components: {
                schemas: {
                  Input: {
                    type: 'object',
                    properties: {
                      voice: {
                        type: 'string',
                        enum: ['V1', 'V2'],
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      } as Response;
    };

    try {
      await expect(resolveVoices({
        provider: 'replicate',
        model: 'acme/shared-schema-model',
        apiKey: 'r8_token',
      })).resolves.toMatchObject({ voices: ['V1', 'V2'] });

      await expect(resolveReplicateVoiceInputKey({
        provider: 'replicate',
        model: 'acme/shared-schema-model',
        apiKey: 'r8_token',
      })).resolves.toBe('voice');

      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('discovers Replicate language input key from model schema', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return {
        ok: true,
        json: async () => ({
          latest_version: {
            openapi_schema: {
              components: {
                schemas: {
                  Input: {
                    type: 'object',
                    properties: {
                      text: { type: 'string' },
                      language_code: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        }),
      } as Response;
    };

    try {
      await expect(resolveReplicateLanguageInputKey({
        provider: 'replicate',
        model: 'acme/schema-language-model',
        apiKey: 'r8_token',
      })).resolves.toBe('language_code');
      await expect(resolveReplicateLanguageInputKey({
        provider: 'replicate',
        model: 'acme/schema-language-model',
        apiKey: 'r8_token',
      })).resolves.toBe('language_code');
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('follows Cog $ref enums when discovering allowed Replicate language values', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        latest_version: {
          openapi_schema: {
            components: {
              schemas: {
                Input: {
                  type: 'object',
                  properties: {
                    text: { type: 'string' },
                    language_code: {
                      allOf: [{ $ref: '#/components/schemas/language_code' }],
                      default: 'en-US',
                    },
                  },
                },
                language_code: { type: 'string', enum: ['en-GB', 'en-US', 'ja-JP'] },
              },
            },
          },
        },
      }),
    } as Response);

    try {
      await expect(resolveReplicateLanguageInput({
        provider: 'replicate',
        model: 'acme/cog-enum-language-model',
        apiKey: 'r8_token',
      })).resolves.toEqual({ key: 'language_code', allowedValues: ['en-GB', 'en-US', 'ja-JP'] });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('discovers Replicate language input key for built-in models too', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return {
        ok: true,
        json: async () => ({
          latest_version: {
            openapi_schema: {
              components: {
                schemas: {
                  Input: {
                    type: 'object',
                    properties: {
                      text: { type: 'string' },
                      language: { type: 'string', enum: ['auto', 'en', 'ja'] },
                    },
                  },
                },
              },
            },
          },
        }),
      } as Response;
    };

    try {
      await expect(resolveReplicateLanguageInputKey({
        provider: 'replicate',
        model: 'minimax/speech-2.8-turbo',
        apiKey: 'r8_token',
      })).resolves.toBe('language');
      await expect(resolveReplicateLanguageInputKey({
        provider: 'replicate',
        model: 'minimax/speech-2.8-turbo',
        apiKey: 'r8_token',
      })).resolves.toBe('language');
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('config helpers', () => {
  test('persists voice preferences by provider/model pair', () => {
    expect(getVoicePreferenceKey('openai', 'tts-1')).toBe('openai:tts-1');

    const voiceUpdate = applyConfigUpdate({
      providerRef: 'openai',
      providerType: 'openai',
      ttsModel: 'tts-1',
      savedVoices: {},
    }, 'voice', 'alloy');
    expect(voiceUpdate.storagePatch).toEqual({
      savedVoices: { 'openai:tts-1': 'alloy' },
      voice: 'alloy',
    });

    const providerUpdate = applyConfigUpdate({
      providerRef: 'openai',
      providerType: 'openai',
      ttsModel: 'tts-1',
      savedVoices: {
        'google-ai-studio:gemini-3.8-flash-tts': 'Kore',
      },
    }, 'providerRef', 'google-ai-studio');
    expect(providerUpdate.storagePatch).toEqual({
      providerRef: 'google-ai-studio',
      voice: '',
    });
  });

  test('a batched save remembers the voice under the new provider and model', () => {
    expect(applyConfigPatch({
      providerRef: 'openai',
      providerType: 'openai',
      ttsModel: 'tts-1',
      savedVoices: { 'openai:tts-1': 'alloy' },
    }, {
      providerRef: 'google-ai-studio',
      providerType: 'google-ai-studio',
      ttsModel: 'gemini-3.8-flash-tts',
      voice: 'Kore',
      voiceSpeed: 1.2,
    })).toEqual({
      providerRef: 'google-ai-studio',
      providerType: 'google-ai-studio',
      ttsModel: 'gemini-3.8-flash-tts',
      voice: 'Kore',
      savedVoices: { 'openai:tts-1': 'alloy', 'google-ai-studio:gemini-3.8-flash-tts': 'Kore' },
      voiceSpeed: 1.2,
    });
  });

});
