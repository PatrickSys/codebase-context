import { afterEach, describe, expect, it, vi } from 'vitest';

describe('getEmbeddingProvider cache key', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.doUnmock('../src/embeddings/openai.js');
  });

  it('rebuilds the OpenAI provider when apiEndpoint changes', async () => {
    const endpoints: string[] = [];
    vi.doMock('../src/embeddings/openai.js', () => ({
      OpenAIEmbeddingProvider: class {
        constructor(_model: string, _apiKey?: string, apiEndpoint?: string) {
          endpoints.push(apiEndpoint ?? '');
        }

        async initialize(): Promise<void> {
          return undefined;
        }
      }
    }));

    const { getEmbeddingProvider } = await import('../src/embeddings/index.js');
    await getEmbeddingProvider({
      provider: 'openai',
      model: 'text-embedding-3-small',
      apiKey: 'sk-test',
      apiEndpoint: 'http://127.0.0.1:11434/v1'
    });
    await getEmbeddingProvider({
      provider: 'openai',
      model: 'text-embedding-3-small',
      apiKey: 'sk-test',
      apiEndpoint: 'http://127.0.0.1:8080/v1'
    });

    expect(endpoints).toEqual(['http://127.0.0.1:11434/v1', 'http://127.0.0.1:8080/v1']);
  });

  it('uses the new API key on the same OpenAI-compatible endpoint', async () => {
    vi.stubEnv('EMBEDDING_PROVIDER', 'openai');
    vi.stubEnv('EMBEDDING_MODEL', 'test-embedding-model');
    vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:8080/v1/');
    const fetch = vi.fn(async () => Response.json({ data: [{ embedding: [0.1] }] }));
    vi.stubGlobal('fetch', fetch);
    const { getEmbeddingProvider } = await import('../src/embeddings/index.js');

    const first = await getEmbeddingProvider({ apiKey: 'fixture-first' });
    const second = await getEmbeddingProvider({ apiKey: 'fixture-second' });
    await expect(second.embed('source')).resolves.toEqual([0.1]);

    expect(second).not.toBe(first);
    await expect(getEmbeddingProvider({ apiKey: 'fixture-second' })).resolves.toBe(second);
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/v1/embeddings',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer fixture-second' }),
        body: JSON.stringify({
          model: 'test-embedding-model',
          input: ['source'],
          encoding_format: 'float'
        })
      })
    );
  });

  it('rebuilds the Ollama provider when the effective timeout changes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({}))
    );
    vi.stubEnv('OLLAMA_REQUEST_TIMEOUT_MS', '500');
    const { getEmbeddingProvider } = await import('../src/embeddings/index.js');
    const config = { provider: 'ollama', model: 'nomic-embed-text' } as const;

    const first = await getEmbeddingProvider(config);
    await expect(getEmbeddingProvider({ ...config, requestTimeoutMs: 500 })).resolves.toBe(first);

    vi.stubEnv('OLLAMA_REQUEST_TIMEOUT_MS', '1000');
    await expect(getEmbeddingProvider(config)).resolves.not.toBe(first);
  });
});
