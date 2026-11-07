import { describe, expect, it } from 'vitest';
import Fuse from 'fuse.js';
import { CodebaseSearcher } from '../src/core/search.js';
import type { CodeChunk } from '../src/types/index.js';
import { asSearcherTestHarness, materializeSourceSnapshot } from './helpers/source-snapshot.js';

function chunk(
  id: string,
  file: string,
  content: string,
  symbol: string,
  startLine = 1
): CodeChunk {
  return {
    id,
    filePath: file,
    relativePath: file,
    content,
    startLine,
    endLine: startLine + content.split('\n').length - 1,
    language: 'typescript',
    framework: 'generic',
    componentType: 'module',
    dependencies: [],
    imports: [],
    exports: [],
    tags: [],
    metadata: { symbolName: symbol }
  };
}

describe('lexical rescue evidence attribution', () => {
  it.each([
    { topic: 'invoice', clue: 'approval' },
    { topic: 'cache', clue: 'eviction' }
  ])(
    'returns the $clue evidence rather than a sibling $topic declaration',
    async ({ topic, clue }) => {
      const chunks = [
        chunk(
          'unrelated-declaration',
          'src/controller.ts',
          `export function ${topic}Error() { return '${topic} failed'; }`,
          `${topic}Error`
        ),
        chunk(
          'topic-evidence',
          'src/controller.ts',
          `export function resolveDecision() { return '${clue} policy'; }`,
          'resolveDecision',
          10
        ),
        ...Array.from({ length: 20 }, (_, i) =>
          chunk(
            `noise-${i}`,
            `src/noise-${i}.ts`,
            `export function ${topic}Helper() { return '${topic}'; }`,
            `${topic}Helper`
          )
        )
      ];
      const snapshot = await materializeSourceSnapshot(chunks, 'cbc-rescue-attribution-');
      try {
        const searcher = new CodebaseSearcher(snapshot.rootPath);
        const state = asSearcherTestHarness(searcher);
        state.initialized = true;
        state.sourceManifest = snapshot.manifest;
        state.embeddingProvider = null;
        state.storageProvider = null;
        state.fuseIndex = new Fuse(chunks, {
          keys: ['content', 'metadata.symbolName', 'relativePath'],
          includeScore: true,
          threshold: 0.4,
          useExtendedSearch: true,
          ignoreLocation: true
        });
        const rescue = searcher as unknown as {
          chunks: CodeChunk[];
          rescueKeywordMatches: (
            query: string,
            limit: number
          ) => Promise<Array<{ item: CodeChunk }>>;
        };
        rescue.chunks = chunks;
        const results = await rescue.rescueKeywordMatches(`${topic} ${clue}`, 5);
        expect(results.map(({ item }) => item.id)).toEqual(['topic-evidence']);
        expect(results[0].item.content).toContain(clue);
        const publicResults = await searcher.search(`${topic} ${clue}`, 5, undefined, {
          useSemanticSearch: false,
          enableQueryExpansion: false,
          enableLowConfidenceRescue: false,
          enableReranker: false
        });
        expect(publicResults[0].metadata.symbolName).toBe('resolveDecision');
        expect(publicResults[0].startLine).toBe(10);
      } finally {
        await snapshot.cleanup();
      }
    }
  );

  it('recognizes explicit flow intent without treating overflow as a process', () => {
    const searcher = new CodebaseSearcher('unused') as unknown as {
      classifyQueryIntent: (query: string) => { intent: string };
    };
    expect(searcher.classifyQueryIntent('cache eviction flow').intent).toBe('FLOW');
    expect(searcher.classifyQueryIntent('cache overflow').intent).toBe('CONCEPTUAL');
  });
});
