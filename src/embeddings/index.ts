export * from './types.js';
export * from './transformers.js';

import {
  EmbeddingProvider,
  EmbeddingConfig,
  DEFAULT_EMBEDDING_CONFIG,
  resolveDefaultApiEndpoint,
  resolveEmbeddingModel,
  resolveEmbeddingProvider,
  resolveOllamaRequestTimeoutMs
} from './types.js';
import { TransformersEmbeddingProvider, MODEL_CONFIGS } from './transformers.js';
import { getOllamaModelDimensions, OllamaEmbeddingProvider } from './ollama.js';
import { assertOptionalDependency } from '../utils/optional-dependency.js';

export function assertEmbeddingRuntimeAvailable(config: Partial<EmbeddingConfig> = {}): void {
  const provider = resolveEmbeddingProvider(config.provider);
  if (provider !== 'openai' && provider !== 'custom' && provider !== 'ollama') {
    assertOptionalDependency('@huggingface/transformers', '^4.2.0');
  }
}

/**
 * Returns expected embedding dimensions for a given config without initializing any provider.
 *
 * Looks up dimensions from MODEL_CONFIGS (the authoritative source shared with the provider
 * implementation) so new models are automatically handled without updating this function.
 */
export function getConfiguredDimensions(config: Partial<EmbeddingConfig> = {}): number {
  const provider = resolveEmbeddingProvider(config.provider);
  const model = config.model || resolveEmbeddingModel(provider);
  if (provider === 'openai') return model.includes('large') ? 3072 : 1536; // text-embedding-3-large: 3072, all others: 1536
  if (provider === 'ollama') return getOllamaModelDimensions(model);
  // Look up from the same MODEL_CONFIGS the provider uses — avoids stale hardcoded guesses
  return MODEL_CONFIGS[model]?.dimensions ?? 384;
}

let cachedProvider: EmbeddingProvider | null = null;
let cachedProviderKey: string | null = null;
const initializingProviders = new Map<string, Promise<EmbeddingProvider>>();

export async function getEmbeddingProvider(
  config: Partial<EmbeddingConfig> = {}
): Promise<EmbeddingProvider> {
  assertEmbeddingRuntimeAvailable(config);
  const providerName = resolveEmbeddingProvider(config.provider);
  const model = config.model || resolveEmbeddingModel(providerName);
  const apiEndpoint = config.apiEndpoint ?? resolveDefaultApiEndpoint(providerName);
  const { apiKey = DEFAULT_EMBEDDING_CONFIG.apiKey } = config;
  const requestTimeoutMs =
    providerName === 'ollama' ? resolveOllamaRequestTimeoutMs(config.requestTimeoutMs) : undefined;
  const providerKey = JSON.stringify([providerName, model, apiEndpoint, apiKey, requestTimeoutMs]);

  if (cachedProvider && cachedProviderKey === providerKey) {
    return cachedProvider;
  }

  const pendingInitialization = initializingProviders.get(providerKey);
  if (pendingInitialization) {
    return pendingInitialization;
  }

  if (providerName === 'custom') {
    throw new Error("Custom provider not implemented. Use 'openai', 'ollama', or 'transformers'.");
  }

  const initialization = (async (): Promise<EmbeddingProvider> => {
    let provider: EmbeddingProvider;
    if (providerName === 'openai') {
      const { OpenAIEmbeddingProvider } = await import('./openai.js');
      provider = new OpenAIEmbeddingProvider(model, apiKey, apiEndpoint);
    } else if (providerName === 'ollama') {
      provider = new OllamaEmbeddingProvider(model, apiEndpoint, requestTimeoutMs);
    } else {
      provider = new TransformersEmbeddingProvider(model);
    }
    await provider.initialize();
    return provider;
  })();

  initializingProviders.set(providerKey, initialization);
  try {
    const provider = await initialization;
    cachedProvider = provider;
    cachedProviderKey = providerKey;
    return provider;
  } finally {
    initializingProviders.delete(providerKey);
  }
}
