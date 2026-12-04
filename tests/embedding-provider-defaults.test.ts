import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OllamaEmbeddingProvider } from '../src/embeddings/ollama.js';

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('EMBEDDING_PROVIDER', 'transformers');
  vi.stubEnv('EMBEDDING_MODEL', undefined);
  vi.stubEnv('OLLAMA_EMBEDDING_DIMENSIONS', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('uses the Ollama model and host when the caller overrides the default OpenAI provider', async () => {
  vi.stubEnv('EMBEDDING_PROVIDER', 'openai');
  vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:8080/v1');
  vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434/');
  const fetch = vi.fn(async (_url: string) => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const { getEmbeddingProvider } = await import('../src/embeddings/index.js');

  const provider = await getEmbeddingProvider({ provider: 'ollama' });

  expect({ model: provider.modelName, url: fetch.mock.lastCall?.[0] }).toEqual({
    model: 'nomic-embed-text',
    url: 'http://127.0.0.1:11434/api/show'
  });
});

it('uses the caller’s Ollama endpoint even when the same model was already initialized', async () => {
  vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const { getEmbeddingProvider } = await import('../src/embeddings/index.js');

  await getEmbeddingProvider({ provider: 'ollama', model: 'nomic-embed-text' });
  await getEmbeddingProvider({
    provider: 'ollama',
    model: 'nomic-embed-text',
    apiEndpoint: 'http://127.0.0.1:11435'
  });

  expect(fetch).toHaveBeenLastCalledWith('http://127.0.0.1:11435/api/show', expect.anything());
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('uses the known Ollama default model size ahead of the unknown-model fallback', async () => {
  vi.stubEnv('OLLAMA_EMBEDDING_DIMENSIONS', '512');
  const { getConfiguredDimensions } = await import('../src/embeddings/index.js');

  expect(getConfiguredDimensions({ provider: 'ollama' })).toBe(768);
  expect(getConfiguredDimensions({ provider: 'ollama', model: 'custom-model' })).toBe(512);
});

it('honors OPENAI_BASE_URL when OpenAI is selected in code', async () => {
  vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:8080/v1/');
  const fetch = vi.fn(async () => Response.json({ data: [{ embedding: [0.1] }] }));
  vi.stubGlobal('fetch', fetch);
  const { getEmbeddingProvider } = await import('../src/embeddings/index.js');

  const provider = await getEmbeddingProvider({ provider: 'openai', apiKey: 'fixture' });
  await expect(provider.embed('source')).resolves.toEqual([0.1]);

  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:8080/v1/embeddings', expect.anything());
});

it('takes the top-level embedding length from Ollama model_info', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      model_info: {
        'example.audio.embedding_length': 1024,
        'example.embedding_length': 1536,
        'general.architecture': 'example'
      },
      parameters: 'embedding_length 512'
    })
  );
  const provider = new OllamaEmbeddingProvider('custom-model');

  await provider.initialize();

  expect(provider.dimensions).toBe(1536);
});

it('reports Ollama as ready only after a successful initialization', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(Response.json({}))
  );
  const provider = new OllamaEmbeddingProvider('nomic-embed-text');

  expect(provider.isReady()).toBe(false);
  await expect(provider.initialize()).rejects.toThrow('not available');
  expect(provider.isReady()).toBe(false);
  await provider.initialize();
  expect(provider.isReady()).toBe(true);
});

it('indexes with the Ollama default model when only the provider is set in index options', async () => {
  vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/api/show')) return Response.json({});
    const { input } = JSON.parse(String(init.body)) as { input: string | string[] };
    const inputs = Array.isArray(input) ? input : [input];
    return Response.json({ embeddings: inputs.map(() => Array(768).fill(0.1)) });
  });
  vi.stubGlobal('fetch', fetch);
  const { CodebaseIndexer } = await import('../src/core/indexer.js');
  const { readIndexMeta } = await import('../src/core/index-meta.js');
  const rootPath = await mkdtemp(join(tmpdir(), 'cbc-ollama-default-'));

  try {
    await writeFile(
      join(rootPath, 'source.ts'),
      'export function greeting() { return "hello"; }\n'
    );
    await new CodebaseIndexer({
      rootPath,
      config: { skipEmbedding: false, embedding: { provider: 'ollama' } }
    }).index();

    expect((await readIndexMeta(rootPath)).artifacts.vectorDb).toMatchObject({
      embeddingProvider: 'ollama',
      embeddingModel: 'nomic-embed-text'
    });
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:11434/api/embed',
      expect.objectContaining({ body: expect.stringContaining('"model":"nomic-embed-text"') })
    );
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
});

it('uses the indexer’s configured Ollama timeout ahead of the environment timeout', async () => {
  vi.stubEnv('OLLAMA_REQUEST_TIMEOUT_MS', '60000');
  const apiEndpoint = 'http://127.0.0.1:11434';
  const requestTimeoutMs = 200;
  vi.stubGlobal('fetch', async (_url: string, { signal }: RequestInit) => {
    signal?.throwIfAborted();
    return Response.json({}, { status: 404 });
  });
  const { CodebaseIndexer } = await import('../src/core/indexer.js');
  const rootPath = await mkdtemp(join(tmpdir(), 'cbc-ollama-timeout-'));
  // Expire the request immediately so a dropped option cannot stall the test.
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());

  try {
    await writeFile(
      join(rootPath, 'source.ts'),
      'export function greeting() { return "hello"; }\n'
    );
    const indexer = new CodebaseIndexer({
      rootPath,
      config: {
        skipEmbedding: false,
        embedding: { provider: 'ollama', apiEndpoint, requestTimeoutMs }
      }
    });

    await expect(indexer.index()).rejects.toThrow(
      `Ollama request to ${apiEndpoint}/api/show timed out after ${requestTimeoutMs} ms`
    );
    expect(timeout).toHaveBeenCalledWith(requestTimeoutMs);
  } finally {
    timeout.mockRestore();
    await rm(rootPath, { recursive: true, force: true });
  }
});
