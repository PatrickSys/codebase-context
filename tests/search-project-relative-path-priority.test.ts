import { expect, it } from 'vitest';
import Fuse from 'fuse.js';
import { CodebaseSearcher } from '../src/core/search.js';
import type { CodeChunk } from '../src/types/index.js';
import { asSearcherTestHarness, materializeSourceSnapshot } from './helpers/source-snapshot.js';

it('ranks the exact project-relative path ahead of a nested suffix match', async () => {
  const chunks: CodeChunk[] = ['src/settings.ts', 'packages/addon/src/settings.ts'].map((file) => ({
    id: file,
    filePath: file,
    relativePath: file,
    content: 'export const defaults = {};',
    startLine: 1,
    endLine: 1,
    language: 'typescript',
    framework: 'generic',
    dependencies: [],
    imports: [],
    exports: [],
    tags: [],
    metadata: {}
  }));
  const snapshot = await materializeSourceSnapshot(chunks);
  try {
    const searcher = new CodebaseSearcher(snapshot.rootPath);
    Object.assign(asSearcherTestHarness(searcher), {
      initialized: true,
      sourceManifest: snapshot.manifest,
      chunks,
      fuseIndex: new Fuse(chunks, {
        keys: ['content', 'relativePath'],
        includeScore: true,
        threshold: 0.4,
        useExtendedSearch: true,
        ignoreLocation: true
      })
    });

    const results = await searcher.search('src/settings.ts', 1, undefined, {
      useSemanticSearch: false,
      enableReranker: false
    });

    expect(results.map((result) => result.filePath)).toEqual([chunks[0].filePath]);
  } finally {
    await snapshot.cleanup();
  }
});
