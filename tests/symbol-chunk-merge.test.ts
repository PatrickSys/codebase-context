import { resolveIndexArtifact } from '../src/core/index-generation.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { analyzerRegistry } from '../src/core/analyzer-registry.js';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import { AngularAnalyzer } from '../src/analyzers/angular/index.js';
import type { CodeChunk } from '../src/types/index.js';
import { KEYWORD_INDEX_FILENAME } from '../src/constants/codebase-context.js';

function persistedChunks(value: unknown): CodeChunk[] {
  if (Array.isArray(value)) return value as CodeChunk[];
  if (value && typeof value === 'object' && 'chunks' in value && Array.isArray(value.chunks)) {
    return value.chunks as CodeChunk[];
  }
  throw new Error('Expected persisted index chunks');
}

interface DeclarationFact {
  name: string;
  ownerChain: string[];
  startLine: number;
  endLine: number;
  declaration: string;
}

interface SourceFactCase {
  id: string;
  filePath: string;
  source: string;
  expectedAnalyzer: string;
  declarations?: DeclarationFact[];
  forbiddenDeclarationNames?: string[];
}

describe('Symbol-aware chunk merge guard', () => {
  let tempDir: string;

  beforeEach(async () => {
    analyzerRegistry.register(new GenericAnalyzer());
    analyzerRegistry.register(new AngularAnalyzer());
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'symbol-chunk-merge-'));
    await fs.writeFile(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ name: 'symbol-chunk-test' })
    );
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('keeps small symbol chunks separate during indexing', async () => {
    await fs.writeFile(
      path.join(tempDir, 'utils.ts'),
      [
        'export function a(): number {',
        '  return 1;',
        '}',
        '',
        'export function b(): number {',
        '  return 2;',
        '}'
      ].join('\n')
    );

    const indexer = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });

    await indexer.index();

    const indexPath = await resolveIndexArtifact(tempDir, KEYWORD_INDEX_FILENAME);
    const indexRaw: unknown = JSON.parse(await fs.readFile(indexPath, 'utf-8'));
    const allChunks = persistedChunks(indexRaw);

    const utilsChunks = allChunks.filter((chunk) => {
      const fileNameFromFilePath = chunk.filePath.split(/[\\/]/).pop();
      const fileNameFromRelativePath = chunk.relativePath.split(/[\\/]/).pop();
      return fileNameFromFilePath === 'utils.ts' || fileNameFromRelativePath === 'utils.ts';
    });

    expect(utilsChunks.length).toBeGreaterThanOrEqual(2);

    const aChunk = utilsChunks.find((chunk) => chunk.metadata?.componentName === 'a');
    const bChunk = utilsChunks.find((chunk) => chunk.metadata?.componentName === 'b');

    expect(aChunk).toBeDefined();
    expect(bChunk).toBeDefined();
    expect(aChunk?.metadata?.symbolAware).toBe(true);
    expect(bChunk?.metadata?.symbolAware).toBe(true);
    expect(aChunk?.metadata?.merged).not.toBe(true);
    expect(bChunk?.metadata?.merged).not.toBe(true);
  });

  it('persists frozen Angular and generic method owners and raw source through normal merging', async () => {
    const fixture = JSON.parse(
      await fs.readFile(
        new URL('./fixtures/angular-declaration-source-facts.json', import.meta.url),
        'utf8'
      )
    ) as { cases: SourceFactCase[] };

    for (const sourceCase of fixture.cases) {
      await fs.writeFile(path.join(tempDir, sourceCase.filePath), sourceCase.source);
    }
    const indexer = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true, respectGitignore: false, include: ['**/*.ts'] }
    });
    await indexer.index();
    const indexPath = await resolveIndexArtifact(tempDir, KEYWORD_INDEX_FILENAME);
    const value: unknown = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    const chunks = persistedChunks(value);

    for (const sourceCase of fixture.cases) {
      const fileChunks = chunks.filter(
        (chunk) => chunk.relativePath.replace(/\\/g, '/') === sourceCase.filePath
      );
      expect(fileChunks.length, sourceCase.id).toBeGreaterThan(0);
      expect(
        fileChunks
          .map((chunk) => chunk.content)
          .join('')
          .replace(/\s/g, ''),
        sourceCase.id
      ).toBe(sourceCase.source.replace(/\s/g, ''));
      for (const chunk of fileChunks) {
        expect(sourceCase.source.includes(chunk.content), sourceCase.id).toBe(true);
      }

      for (const declaration of sourceCase.declarations ?? []) {
        const matches = fileChunks.filter(
          (chunk) =>
            chunk.metadata?.symbolName === declaration.name &&
            JSON.stringify(chunk.metadata?.symbolPath) === JSON.stringify(declaration.ownerChain)
        );
        expect(matches, `${sourceCase.id}:${declaration.ownerChain.join('.')}`).toHaveLength(1);
        const [chunk] = matches;
        expect(chunk.content).toBe(declaration.declaration);
        expect(chunk.startLine).toBe(declaration.startLine);
        expect(chunk.endLine).toBe(declaration.endLine);
        expect(chunk.metadata?.componentName).toBe(declaration.name);
        expect(chunk.metadata?.symbolAware).toBe(true);
        expect(chunk.metadata?.merged).not.toBe(true);
        if (sourceCase.expectedAnalyzer === 'angular') expect(chunk.framework).toBe('angular');
      }
      for (const forbidden of sourceCase.forbiddenDeclarationNames ?? []) {
        expect(
          fileChunks.some(
            (chunk) =>
              chunk.metadata?.symbolName === forbidden ||
              chunk.metadata?.componentName === forbidden
          ),
          `${sourceCase.id}:reference-only ${forbidden}`
        ).toBe(false);
      }
    }
  });
});
