import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pipeline: vi.fn()
}));

vi.mock('@huggingface/transformers', () => ({
  pipeline: mocks.pipeline
}));

describe('embedding memory bounds', () => {
  afterEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    mocks.pipeline.mockReset();
  });

  it('shares a pending model initialization across concurrent provider requests', async () => {
    mocks.pipeline.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return async () => ({ data: Float32Array.of(1) });
    });

    const { getEmbeddingProvider } = await import('../src/embeddings/index.js');
    const [first, second] = await Promise.all([
      getEmbeddingProvider({ provider: 'transformers' }),
      getEmbeddingProvider({ provider: 'transformers' })
    ]);

    expect(first).toBe(second);
    expect(mocks.pipeline).toHaveBeenCalledTimes(1);
  });

  it('allows a later provider request to retry after initialization fails', async () => {
    let attempts = 0;
    mocks.pipeline.mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary model initialization failure');
      return async () => ({ data: Float32Array.of(1) });
    });

    const { getEmbeddingProvider } = await import('../src/embeddings/index.js');
    await expect(getEmbeddingProvider({ provider: 'transformers' })).rejects.toThrow(
      'temporary model initialization failure'
    );
    const provider = await getEmbeddingProvider({ provider: 'transformers' });

    expect(provider.isReady()).toBe(true);
    expect(mocks.pipeline).toHaveBeenCalledTimes(2);
  });

  it('caps a high ONNX thread override at four', async () => {
    vi.stubEnv('CODEBASE_CONTEXT_ONNX_THREADS', '1000');
    mocks.pipeline.mockImplementation(async () => async () => ({ data: Float32Array.of(1) }));

    const { TransformersEmbeddingProvider } = await import('../src/embeddings/transformers.js');
    await new TransformersEmbeddingProvider().initialize();

    expect(mocks.pipeline).toHaveBeenCalledWith('feature-extraction', 'Xenova/bge-small-en-v1.5', {
      dtype: 'q8',
      session_options: { intraOpNumThreads: 4, interOpNumThreads: 1 }
    });
  });

  it('honors a lower positive ONNX thread override', async () => {
    vi.stubEnv('CODEBASE_CONTEXT_ONNX_THREADS', '2');
    mocks.pipeline.mockImplementation(async () => async () => ({ data: Float32Array.of(1) }));

    const { TransformersEmbeddingProvider } = await import('../src/embeddings/transformers.js');
    await new TransformersEmbeddingProvider().initialize();

    expect(mocks.pipeline).toHaveBeenCalledWith('feature-extraction', 'Xenova/bge-small-en-v1.5', {
      dtype: 'q8',
      session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 }
    });
  });
});
