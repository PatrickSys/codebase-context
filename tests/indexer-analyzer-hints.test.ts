import { resolveIndexArtifact } from '../src/core/index-generation.js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { analyzerRegistry } from '../src/core/analyzer-registry.js';
import { AngularAnalyzer } from '../src/analyzers/angular/index.js';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import {
  CODEBASE_CONTEXT_DIRNAME,
  INTELLIGENCE_FILENAME,
  KEYWORD_INDEX_FILENAME
} from '../src/constants/codebase-context.js';

type IndexChunk = {
  filePath: string;
  componentType?: string;
  framework?: string;
};

async function readIndexedChunks(rootPath: string): Promise<IndexChunk[]> {
  const indexPath = await resolveIndexArtifact(rootPath, KEYWORD_INDEX_FILENAME);
  const indexRaw = JSON.parse(await fs.readFile(indexPath, 'utf-8')) as Record<string, unknown>;

  if (Array.isArray(indexRaw)) {
    return indexRaw as IndexChunk[];
  }

  if (Array.isArray(indexRaw.chunks)) {
    return indexRaw.chunks as IndexChunk[];
  }

  throw new Error(`Unexpected index format in ${indexPath}`);
}

describe('Indexer analyzer hints', () => {
  let tempDir: string;

  beforeAll(() => {
    if (!analyzerRegistry.get('angular')) {
      analyzerRegistry.register(new AngularAnalyzer());
    }
    if (!analyzerRegistry.get('generic')) {
      analyzerRegistry.register(new GenericAnalyzer());
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('indexes project-local extra extensions when a preferred analyzer is configured', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-analyzer-hints-'));
    await fs.writeFile(
      path.join(tempDir, 'widget.sfc'),
      'export function renderWidget() { return "ok"; }\n'
    );

    const indexer = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      projectOptions: {
        preferredAnalyzer: 'generic',
        extraFileExtensions: ['.sfc']
      }
    });

    const stats = await indexer.index();
    const chunks = await readIndexedChunks(tempDir);

    expect(stats.indexedFiles).toBe(1);
    expect(chunks.some((chunk) => chunk.filePath.endsWith('widget.sfc'))).toBe(true);
  });

  it('honors extra extensions during incremental reindexing', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-analyzer-hints-'));
    const hintedFile = path.join(tempDir, 'widget.sfc');
    await fs.writeFile(hintedFile, 'export const value = 1;\n');

    const projectOptions = {
      preferredAnalyzer: 'generic',
      extraFileExtensions: ['sfc']
    };

    await new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      projectOptions
    }).index();

    await fs.writeFile(hintedFile, 'export const value = 2;\n');

    const stats = await new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      projectOptions,
      incrementalOnly: true
    }).index();

    expect(stats.incremental).toBeDefined();
    expect(stats.incremental?.changed).toBe(1);
  });

  it('reclassifies an already indexed extension when it becomes an analyzer hint', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-analyzer-hints-'));
    await fs.writeFile(path.join(tempDir, 'route.ts'), 'export function route() { return 1; }');

    const options = { rootPath: tempDir, config: { skipEmbedding: true } };
    const before = await new CodebaseIndexer({
      ...options,
      projectOptions: { preferredAnalyzer: 'angular' }
    }).index();
    expect(await readIndexedChunks(tempDir)).toMatchObject([{ framework: 'generic' }]);

    const changed = await new CodebaseIndexer({
      ...options,
      incrementalOnly: true,
      projectOptions: { preferredAnalyzer: 'angular', extraFileExtensions: ['TS'] }
    }).index();
    expect(changed.buildId).not.toBe(before.buildId);
    expect(await readIndexedChunks(tempDir)).toMatchObject([{ framework: 'angular' }]);

    const unchanged = await new CodebaseIndexer({
      ...options,
      incrementalOnly: true,
      projectOptions: { preferredAnalyzer: 'angular', extraFileExtensions: [' .ts ', 'ts'] }
    }).index();
    expect(unchanged.buildId).toBe(changed.buildId);
  });

  it('warns once and falls back to default analyzer selection when the preferred analyzer is missing', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-analyzer-hints-'));
    await fs.writeFile(
      path.join(tempDir, 'app.component.ts'),
      [
        'import { Component } from "@angular/core";',
        '',
        '@Component({',
        '  selector: "app-root",',
        '  template: "<p>Hello</p>"',
        '})',
        'export class AppComponent {}'
      ].join('\n')
    );

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      projectOptions: {
        preferredAnalyzer: 'missing-analyzer'
      }
    }).index();

    const chunks = await readIndexedChunks(tempDir);

    expect(warnSpy).toHaveBeenCalledOnce();
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('missing-analyzer');
    expect(chunks.some((chunk) => chunk.componentType === 'component')).toBe(true);
  });

  it('keeps default behavior unchanged when no analyzer hints are configured', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-analyzer-hints-'));
    await fs.writeFile(
      path.join(tempDir, 'widget.sfc'),
      'export function renderWidget() { return "ignored"; }\n'
    );

    const stats = await new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    }).index();
    const chunks = await readIndexedChunks(tempDir);

    expect(stats.indexedFiles).toBe(0);
    expect(chunks).toEqual([]);
  });

  it('stores pattern examples and golden files as project-relative paths', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-analyzer-hints-'));
    const web = 'apps/web/src/app/core/session.service.ts';
    const admin = 'apps/admin/src/app/core/session.service.ts';
    const service = [
      "import { Injectable, inject } from '@angular/core';",
      "import { HttpClient } from '@angular/common/http';",
      "import { BehaviorSubject } from 'rxjs';",
      '',
      "@Injectable({ providedIn: 'root' })",
      'export class SessionService {',
      '  private readonly http = inject(HttpClient);',
      '  readonly user$ = new BehaviorSubject<string | null>(null);',
      '}'
    ].join('\n');
    await fs.writeFile(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ dependencies: { '@angular/core': '^17.0.0' } })
    );
    for (const file of [web, admin]) {
      await fs.mkdir(path.dirname(path.join(tempDir, file)), { recursive: true });
      await fs.writeFile(path.join(tempDir, file), service);
    }

    await new CodebaseIndexer({ rootPath: tempDir, config: { skipEmbedding: true } }).index();

    const intelligencePath = await resolveIndexArtifact(tempDir, INTELLIGENCE_FILENAME);
    const intelligence = JSON.parse(await fs.readFile(intelligencePath, 'utf-8'));
    // Golden files need two pattern kinds (inject + BehaviorSubject). Both files share their
    // last three path segments; each keeps its own entry.
    expect(intelligence.goldenFiles.map((entry: { file: string }) => entry.file).sort()).toEqual([
      admin,
      web
    ]);
    const example = intelligence.patterns.dependencyInjection?.primary?.canonicalExample?.file;
    expect([web, admin]).toContain(example);
  });
});
