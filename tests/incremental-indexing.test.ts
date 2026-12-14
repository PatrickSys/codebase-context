import { resolveIndexArtifact } from '../src/core/index-generation.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { handleCliCommand } from '../src/cli.js';
import { readIndexMeta } from '../src/core/index-meta.js';
import { readManifest } from '../src/core/manifest.js';
import {
  CODEBASE_CONTEXT_DIRNAME,
  MANIFEST_FILENAME,
  KEYWORD_INDEX_FILENAME,
  INDEXING_STATS_FILENAME
} from '../src/constants/codebase-context.js';

describe('Incremental Indexing', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const searchableFiles = async () => {
    const indexPath = await resolveIndexArtifact(tempDir, KEYWORD_INDEX_FILENAME);
    const { chunks } = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
      chunks: { relativePath: string }[];
    };
    return chunks.map((chunk) => chunk.relativePath);
  };

  it('should create manifest file after full index', async () => {
    await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const x = 1;');

    const indexer = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });

    await indexer.index();

    const manifestPath = await resolveIndexArtifact(tempDir, MANIFEST_FILENAME);
    const manifest = await readManifest(manifestPath);
    expect(manifest).not.toBeNull();
    expect(manifest!.version).toBe(1);
    expect(Object.keys(manifest!.files).length).toBeGreaterThan(0);
  });

  it('should return early with no changes in incremental mode', async () => {
    await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const x = 1;');

    // Full index first
    const indexer1 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });
    await indexer1.index();

    // Incremental index — nothing changed
    const indexer2 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      incrementalOnly: true
    });
    const stats = await indexer2.index();

    expect(stats.incremental).toBeDefined();
    expect(stats.incremental!.added).toBe(0);
    expect(stats.incremental!.changed).toBe(0);
    expect(stats.incremental!.deleted).toBe(0);
    expect(stats.incremental!.unchanged).toBeGreaterThan(0);
    // Duration should be very fast since nothing happened
    expect(stats.duration).toBeLessThan(5000);
  });

  it('reapplies the chunk limit when the source include order changes', async () => {
    await fs.writeFile(path.join(tempDir, 'first.ts'), 'export const uniqueApples = 1;');
    await fs.writeFile(path.join(tempDir, 'second.ts'), 'export const uniqueCherries = 2;');
    const indexer = (include: string[], incrementalOnly: boolean) =>
      new CodebaseIndexer({
        rootPath: tempDir,
        config: { skipEmbedding: true, parsing: { maxChunks: 1 }, include },
        incrementalOnly
      });

    const before = await indexer(['first.ts', 'second.ts'], false).index();
    expect(await searchableFiles()).toEqual(['first.ts']);
    const after = await indexer(['second.ts', 'first.ts'], true).index();
    expect(after.buildId).not.toBe(before.buildId);
    expect(await searchableFiles()).toEqual(['second.ts']);
  });

  it.each([
    { setting: 'maxChunks', before: { maxChunks: 1 }, after: { maxChunks: 2 }, sizes: [63, 65] },
    {
      setting: 'maxFileSize',
      before: { maxFileSize: 64 },
      after: { maxFileSize: 128 },
      sizes: [63, 65],
      initialFiles: ['first.ts']
    },
    {
      setting: 'maxFileSize',
      before: { maxFileSize: 64 },
      after: { maxFileSize: 128 },
      sizes: [30, 32],
      initialFiles: ['first.ts', 'second.ts']
    }
  ])('rebuilds the CLI index when parsing.$setting changes ($sizes bytes)', async (fixture) => {
    const [firstSize, secondSize] = fixture.sizes;
    const first = 'export const uniqueApples = 1;'.padEnd(firstSize);
    const second = 'export const uniqueCherries = 2;'.padEnd(secondSize);
    expect(Buffer.byteLength(first)).toBe(firstSize);
    expect(Buffer.byteLength(second)).toBe(secondSize);
    await fs.writeFile(path.join(tempDir, 'first.ts'), first);
    await fs.writeFile(path.join(tempDir, 'second.ts'), second);
    const configDir = path.join(tempDir, '.profile');
    const configPath = path.join(configDir, 'config.json');
    await fs.mkdir(configDir);
    const configure = (parsing: { maxChunks?: number; maxFileSize?: number }) =>
      fs.writeFile(configPath, JSON.stringify({ projects: [{ root: tempDir, parsing }] }));
    vi.stubEnv('CODEBASE_ROOT', tempDir);
    vi.stubEnv('CODEBASE_CONTEXT_CONFIG_PATH', configPath);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await configure(fixture.before);
      await handleCliCommand(['reindex', '--json']);
      const before = await readIndexMeta(tempDir);
      expect(before.indexingInputs).toMatchObject(fixture.before);
      const initialFiles = await searchableFiles();
      if (fixture.initialFiles) expect(initialFiles.sort()).toEqual(fixture.initialFiles);
      else expect(initialFiles).toHaveLength(1);

      // With both files already eligible, only the setting change should force a rebuild.
      if (fixture.initialFiles?.length === 2) {
        await handleCliCommand(['reindex', '--incremental', '--json']);
        expect(JSON.parse(stdout.mock.lastCall?.[0])).toMatchObject({ status: 'ready' });
        expect((await readIndexMeta(tempDir)).buildId).toBe(before.buildId);
      }

      await configure(fixture.after);
      await handleCliCommand(['reindex', '--incremental', '--json']);
      expect(JSON.parse(stdout.mock.lastCall?.[0])).toMatchObject({ status: 'ready' });
      const after = await readIndexMeta(tempDir);
      expect(after.buildId).not.toBe(before.buildId);
      expect(after.indexingInputs).toMatchObject(fixture.after);
      expect((await searchableFiles()).sort()).toEqual(['first.ts', 'second.ts']);
      for (const [query, file] of [
        ['uniqueApples', 'first.ts'],
        ['uniqueCherries', 'second.ts']
      ]) {
        await handleCliCommand(['search', '--query', query, '--json']);
        const result = JSON.parse(stdout.mock.lastCall?.[0]) as { results: { file: string }[] };
        expect(result.results.map((match) => path.basename(match.file).split(':')[0])).toContain(
          file
        );
      }
    } finally {
      stdout.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('should preserve indexedFiles and totalChunks in short-circuit (nothing changed)', async () => {
    // Use files substantial enough to produce chunks
    await fs.writeFile(
      path.join(tempDir, 'service.ts'),
      [
        'import { Injectable } from "@angular/core";',
        '',
        '@Injectable({ providedIn: "root" })',
        'export class UserService {',
        '  private users: string[] = [];',
        '',
        '  getUsers(): string[] {',
        '    return this.users;',
        '  }',
        '',
        '  addUser(name: string): void {',
        '    this.users.push(name);',
        '  }',
        '}'
      ].join('\n')
    );
    await fs.writeFile(
      path.join(tempDir, 'utils.ts'),
      [
        'export function formatDate(date: Date): string {',
        '  return date.toISOString().split("T")[0];',
        '}',
        '',
        'export function capitalize(str: string): string {',
        '  return str.charAt(0).toUpperCase() + str.slice(1);',
        '}',
        '',
        'export function range(n: number): number[] {',
        '  return Array.from({ length: n }, (_, i) => i);',
        '}'
      ].join('\n')
    );

    // Full index first
    const indexer1 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });
    const fullStats = await indexer1.index();

    // Incremental index — nothing changed (short-circuit)
    const indexer2 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      incrementalOnly: true
    });
    const incStats = await indexer2.index();

    // Key invariant: short-circuit stats must match full index, not reset to 0
    expect(incStats.indexedFiles).toBe(fullStats.indexedFiles);
    expect(incStats.totalChunks).toBe(fullStats.totalChunks);
    expect(incStats.totalFiles).toBe(fullStats.totalFiles);
  });

  it('should prefer persisted stats over keyword index in no-op incremental runs', async () => {
    await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const x = 1;');

    const fullIndexer = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });
    await fullIndexer.index();

    const contextDir = path.join(tempDir, CODEBASE_CONTEXT_DIRNAME);
    await fs.writeFile(
      await resolveIndexArtifact(path.dirname(contextDir), INDEXING_STATS_FILENAME),
      JSON.stringify(
        {
          indexedFiles: 77,
          totalChunks: 1234,
          totalFiles: 88,
          generatedAt: new Date().toISOString()
        },
        null,
        2
      )
    );
    await fs.writeFile(
      await resolveIndexArtifact(path.dirname(contextDir), KEYWORD_INDEX_FILENAME),
      JSON.stringify([])
    );

    const incIndexer = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      incrementalOnly: true
    });
    const stats = await incIndexer.index();

    expect(stats.indexedFiles).toBe(77);
    expect(stats.totalChunks).toBe(1234);
    expect(stats.totalFiles).toBe(1);
  });

  it('should detect changed files in incremental mode', async () => {
    await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const x = 1;');

    // Full index first
    const indexer1 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });
    await indexer1.index();

    // Modify a file
    await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const x = 2; // changed');

    // Incremental index
    const indexer2 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      incrementalOnly: true
    });
    const stats = await indexer2.index();

    expect(stats.incremental).toBeDefined();
    expect(stats.incremental!.changed).toBeGreaterThanOrEqual(1);
  });

  it('should detect new files in incremental mode', async () => {
    await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const x = 1;');

    // Full index first
    const indexer1 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });
    await indexer1.index();

    // Add a new file
    await fs.writeFile(
      path.join(tempDir, 'utils.ts'),
      'export function add(a: number, b: number) { return a + b; }'
    );

    // Incremental index
    const indexer2 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      incrementalOnly: true
    });
    const stats = await indexer2.index();

    expect(stats.incremental).toBeDefined();
    expect(stats.incremental!.added).toBeGreaterThanOrEqual(1);
  });

  it('should detect deleted files in incremental mode', async () => {
    await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const x = 1;');
    await fs.writeFile(path.join(tempDir, 'delete-me.ts'), 'export const y = 2;');

    // Full index first
    const indexer1 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });
    await indexer1.index();

    // Delete a file
    await fs.unlink(path.join(tempDir, 'delete-me.ts'));

    // Incremental index
    const indexer2 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      incrementalOnly: true
    });
    const stats = await indexer2.index();

    expect(stats.incremental).toBeDefined();
    expect(stats.incremental!.deleted).toBeGreaterThanOrEqual(1);
  });

  it('should fall back to full-like behavior when no manifest exists', async () => {
    await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const x = 1;');

    // Run incremental without prior full index (no manifest)
    const indexer = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      incrementalOnly: true
    });
    const stats = await indexer.index();

    // Should treat all files as "added" since there's no old manifest
    expect(stats.incremental).toBeDefined();
    expect(stats.incremental!.added).toBeGreaterThan(0);
    expect(stats.incremental!.unchanged).toBe(0);
    expect(stats.incremental!.deleted).toBe(0);

    // Manifest should be created
    const manifestPath = await resolveIndexArtifact(tempDir, MANIFEST_FILENAME);
    const manifest = await readManifest(manifestPath);
    expect(manifest).not.toBeNull();
  });

  it('should update manifest after incremental index', async () => {
    await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const x = 1;');

    // Full index
    const indexer1 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });
    await indexer1.index();

    const manifestPath = await resolveIndexArtifact(tempDir, MANIFEST_FILENAME);
    const manifest1 = await readManifest(manifestPath);

    // Add a new file
    await fs.writeFile(path.join(tempDir, 'new.ts'), 'export const y = 2;');

    // Incremental index
    const indexer2 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      incrementalOnly: true
    });
    await indexer2.index();

    const manifest2 = await readManifest(await resolveIndexArtifact(tempDir, MANIFEST_FILENAME));
    expect(manifest2).not.toBeNull();

    // New manifest should have more files
    expect(Object.keys(manifest2!.files).length).toBeGreaterThan(
      Object.keys(manifest1!.files).length
    );
  });

  it('should regenerate keyword index with all chunks during incremental', async () => {
    await fs.writeFile(path.join(tempDir, 'a.ts'), 'export const a = 1;');
    await fs.writeFile(path.join(tempDir, 'b.ts'), 'export const b = 2;');

    // Full index
    const indexer1 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });
    await indexer1.index();

    const indexPath = await resolveIndexArtifact(tempDir, KEYWORD_INDEX_FILENAME);
    const fullIndexRaw = JSON.parse(await fs.readFile(indexPath, 'utf-8')) as any;
    const fullIndex = Array.isArray(fullIndexRaw)
      ? fullIndexRaw
      : Array.isArray(fullIndexRaw?.chunks)
        ? fullIndexRaw.chunks
        : [];

    // Modify one file
    await fs.writeFile(path.join(tempDir, 'a.ts'), 'export const a = 999;');

    // Incremental index
    const indexer2 = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true },
      incrementalOnly: true
    });
    await indexer2.index();

    // Keyword index should still contain chunks from ALL files (not just changed ones)
    const incrementalRaw = JSON.parse(
      await fs.readFile(await resolveIndexArtifact(tempDir, KEYWORD_INDEX_FILENAME), 'utf-8')
    ) as any;
    const incrementalIndex = Array.isArray(incrementalRaw)
      ? incrementalRaw
      : Array.isArray(incrementalRaw?.chunks)
        ? incrementalRaw.chunks
        : [];
    expect(incrementalIndex.length).toBeGreaterThanOrEqual(fullIndex.length);
  });

  it('should not include incremental stats in full index', async () => {
    await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const x = 1;');

    const indexer = new CodebaseIndexer({
      rootPath: tempDir,
      config: { skipEmbedding: true }
    });
    const stats = await indexer.index();

    expect(stats.incremental).toBeUndefined();
  });
});
