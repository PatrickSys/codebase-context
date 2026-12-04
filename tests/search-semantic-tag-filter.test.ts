import { expect, it, vi } from 'vitest';
import { CodebaseSearcher } from '../src/core/search.js';
import type { CodeChunk } from '../src/types/index.js';
import { asSearcherTestHarness, materializeSourceSnapshot } from './helpers/source-snapshot.js';

it('returns only matching tags and refills past an untagged semantic prefix', async () => {
  const chunks: CodeChunk[] = Array.from({ length: 31 }, (_, index) => {
    const file = `src/module-${index}.ts`;
    const componentType = index === 30 ? 'service' : 'controller';
    return {
      id: file,
      filePath: file,
      relativePath: file,
      content: `export const employee${index} = 'directory';`,
      startLine: 1,
      endLine: 1,
      language: 'typescript',
      componentType,
      dependencies: [],
      imports: [],
      exports: [],
      tags: [componentType],
      metadata: {}
    };
  });
  const snapshot = await materializeSourceSnapshot(chunks);
  try {
    const searcher = new CodebaseSearcher(snapshot.rootPath);
    const harness = asSearcherTestHarness(searcher);
    harness.initialized = true;
    harness.sourceManifest = snapshot.manifest;
    harness.embeddingProvider = { embed: vi.fn(async () => [0.1, 0.2]) };
    harness.storageProvider = {
      search: vi.fn(async (_vector: number[], limit: number) =>
        chunks.slice(0, limit).map((chunk) => ({ chunk, score: 0.9, distance: 0.1 }))
      )
    };
    Object.assign(searcher, { chunks });

    const results = await searcher.search(
      'employee directory',
      1,
      { tags: ['service'] },
      { enableReranker: false }
    );

    expect(results.map(({ filePath }) => filePath)).toEqual([chunks[30].filePath]);
  } finally {
    await snapshot.cleanup();
  }
});
