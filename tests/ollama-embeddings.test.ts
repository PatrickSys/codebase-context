import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { getEmbeddingProvider } from '../src/embeddings/index.js';
import { OllamaEmbeddingProvider } from '../src/embeddings/ollama.js';
import { resolveOllamaRequestTimeoutMs } from '../src/embeddings/types.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('resolveOllamaRequestTimeoutMs', () => {
  it('defaults to 120 seconds when the environment setting is absent', () => {
    vi.stubEnv('OLLAMA_REQUEST_TIMEOUT_MS', undefined);
    expect(resolveOllamaRequestTimeoutMs()).toBe(120_000);
  });

  it.each([1, 2 ** 31 - 1])('accepts a configured boundary of %i ms', (timeoutMs) => {
    vi.stubEnv('OLLAMA_REQUEST_TIMEOUT_MS', '1000');
    expect(resolveOllamaRequestTimeoutMs(timeoutMs)).toBe(timeoutMs);
  });

  it.each([0, -1, 1.5, NaN, 2 ** 31])('rejects an invalid configured value of %s', (timeoutMs) => {
    vi.stubEnv('OLLAMA_REQUEST_TIMEOUT_MS', '1000');
    expect(() => resolveOllamaRequestTimeoutMs(timeoutMs)).toThrow(RangeError);
  });

  it.each(['30s', '0', '-1', '1.5', '2147483648'])(
    'uses the default for an invalid environment value of %s',
    (timeoutMs) => {
      vi.stubEnv('OLLAMA_REQUEST_TIMEOUT_MS', timeoutMs);
      expect(resolveOllamaRequestTimeoutMs()).toBe(120_000);
    }
  );

  it('uses the environment timeout when the caller leaves the option unset', () => {
    vi.stubEnv('OLLAMA_REQUEST_TIMEOUT_MS', '2500');
    expect(resolveOllamaRequestTimeoutMs()).toBe(2500);
  });
});

function makeFetchResponse(body: unknown, ok = true, status = 200) {
  return Promise.resolve({
    ok,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body))
  } as Response);
}

describe('OllamaEmbeddingProvider', () => {
  it('uses known dimensions for nomic-embed-text', () => {
    const provider = new OllamaEmbeddingProvider('nomic-embed-text');
    expect(provider.dimensions).toBe(768);
  });

  it('initialize() throws when the model is missing on the server', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(makeFetchResponse({ error: 'not found' }, false, 404))
    );

    const provider = new OllamaEmbeddingProvider('nomic-embed-text', 'http://127.0.0.1:11434');
    await expect(provider.initialize()).rejects.toThrow('not available');
  });

  it('initialize() resolves when /api/show succeeds', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(makeFetchResponse({ modelfile: 'FROM nomic-embed-text' }))
    );

    const provider = new OllamaEmbeddingProvider('nomic-embed-text');
    await expect(provider.initialize()).resolves.toBeUndefined();
  });

  it('embedBatch() posts to /api/embed with model and input', async () => {
    const mockFetch = vi.fn().mockReturnValue(
      makeFetchResponse({
        embeddings: [[0.1, 0.2, 0.3]]
      })
    );
    vi.stubGlobal('fetch', mockFetch);

    const provider = new OllamaEmbeddingProvider('nomic-embed-text', 'http://localhost:11434');
    const result = await provider.embedBatch(['hello world']);

    expect(result).toEqual([[0.1, 0.2, 0.3]]);
    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://localhost:11434/api/embed');
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('nomic-embed-text');
    expect(body.input).toBe('hello world');
  });

  it('embedBatch() sends array input for multiple texts', async () => {
    const mockFetch = vi.fn().mockReturnValue(
      makeFetchResponse({
        embeddings: [
          [0.1, 0.2],
          [0.3, 0.4]
        ]
      })
    );
    vi.stubGlobal('fetch', mockFetch);

    const provider = new OllamaEmbeddingProvider('nomic-embed-text');
    await provider.embedBatch(['a', 'b']);

    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.input).toEqual(['a', 'b']);
  });

  it('embedBatch() returns [] for empty input', async () => {
    const provider = new OllamaEmbeddingProvider('nomic-embed-text');
    await expect(provider.embedBatch([])).resolves.toEqual([]);
  });

  it('embedBatch() throws on non-ok API response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(makeFetchResponse({ error: 'server error' }, false, 500))
    );

    const provider = new OllamaEmbeddingProvider('nomic-embed-text');
    await expect(provider.embedBatch(['test'])).rejects.toThrow('500');
  });

  it('embed() delegates to embedBatch', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(makeFetchResponse({ embeddings: [[0.5, 0.6]] }))
    );

    const provider = new OllamaEmbeddingProvider('nomic-embed-text');
    await expect(provider.embed('hello')).resolves.toEqual([0.5, 0.6]);
  });

  it.each([
    { path: '/api/show', sendHeaders: false },
    { path: '/api/embed', sendHeaders: false },
    { path: '/api/show', sendHeaders: true },
    { path: '/api/embed', sendHeaders: true }
  ])(
    'times out $path when the server stalls (headers sent: $sendHeaders)',
    async ({ path, sendHeaders }) => {
      const requests: (string | undefined)[] = [];
      const server = createServer((request, response) => {
        requests.push(request.url);
        if (request.url !== path) {
          response.end('{}');
        } else if (sendHeaders) {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.write('{');
        }
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');

      try {
        const address = server.address();
        if (address === null || typeof address === 'string')
          throw new Error('Expected TCP address');
        const apiEndpoint = `http://127.0.0.1:${address.port}`;
        const timeoutMs = 200;
        vi.stubEnv('OLLAMA_REQUEST_TIMEOUT_MS', path === '/api/show' ? '60000' : String(timeoutMs));
        const config = { provider: 'ollama', model: 'nomic-embed-text', apiEndpoint } as const;
        const call =
          path === '/api/show'
            ? getEmbeddingProvider({ ...config, requestTimeoutMs: timeoutMs })
            : getEmbeddingProvider(config).then((provider) => provider.embed('source'));

        // Bound the regression test even when the application deadline is absent.
        let guard: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
          guard = setTimeout(() => reject(new Error('Request exceeded test deadline')), 2000);
        });
        try {
          await expect(Promise.race([call, deadline])).rejects.toThrow(
            `Ollama request to ${apiEndpoint}${path} timed out after ${timeoutMs} ms`
          );
          expect(requests).toContain(path);
        } finally {
          clearTimeout(guard);
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
      }
    }
  );
});
