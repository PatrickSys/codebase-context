import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { RELATIONSHIPS_FILENAME } from '../src/constants/codebase-context.js';
import { makePaths } from '../src/project-state.js';
import { handle } from '../src/tools/search-codebase.js';
import type { SearchResponse, ToolContext } from '../src/tools/types.js';
import { InternalFileGraph } from '../src/utils/usage-tracker.js';

const { searchWithCoverage } = vi.hoisted(() => ({ searchWithCoverage: vi.fn() }));
vi.mock('../src/core/search.js', () => ({
  CodebaseSearcher: class {
    searchWithCoverage = searchWithCoverage;
  }
}));

it.each([
  { name: 'suffix collisions', alias: false, windowsSeparators: false, sidecar: true },
  {
    name: 'a real path through a root alias',
    alias: true,
    windowsSeparators: false,
    sidecar: false
  },
  { name: 'Windows separators', alias: true, windowsSeparators: true, sidecar: true }
])('uses exact import paths with $name', async ({ alias, windowsSeparators, sidecar }) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-graph-path-'));
  try {
    const realRoot = path.join(await fs.realpath(tempDir), 'project');
    await fs.mkdir(realRoot);
    const rootPath = alias ? path.join(tempDir, 'alias') : realRoot;
    if (alias) {
      await fs.symlink(realRoot, rootPath, process.platform === 'win32' ? 'junction' : 'dir');
    }
    const paths = makePaths(rootPath);
    const sourceDir = sidecar ? 'src' : '..app';
    const target = `${sourceDir}/config.ts`;
    const caller = `${sourceDir}/bootstrap.ts`;
    const entry = `${sourceDir}/entry.ts`;
    const workerTarget = `packages/worker/${target}`;
    const workerCaller = `packages/worker/${caller}`;
    const graph = new InternalFileGraph(realRoot);
    graph.trackImport(path.join(realRoot, caller), path.join(realRoot, target), 4);
    graph.trackImport(path.join(realRoot, entry), path.join(realRoot, caller), 7);
    graph.trackImport(path.join(realRoot, workerCaller), path.join(realRoot, workerTarget));
    graph.trackImport(
      path.join(realRoot, 'packages/worker-entry.ts'),
      path.join(realRoot, workerCaller)
    );

    await fs.mkdir(paths.baseDir);
    if (sidecar) {
      await fs.writeFile(paths.intelligence, '{}');
      await fs.writeFile(
        path.join(paths.baseDir, RELATIONSHIPS_FILENAME),
        JSON.stringify({
          graph: {
            ...graph.toJSON(),
            importedBy: {
              [target]: [caller],
              [caller]: [entry],
              [workerTarget]: [workerCaller],
              [workerCaller]: ['packages/worker-entry.ts']
            }
          }
        })
      );
    } else {
      await fs.writeFile(paths.intelligence, JSON.stringify({ internalFileGraph: graph.toJSON() }));
    }

    const result = {
      startLine: 1,
      endLine: 1,
      summary: 'Application configuration',
      snippet: 'export const appConfig = {}',
      metadata: {},
      score: 0.9
    };
    const targetPath = path.join(windowsSeparators ? rootPath : realRoot, target);
    searchWithCoverage.mockResolvedValue({
      results: [
        {
          ...result,
          filePath: windowsSeparators
            ? targetPath.replace(/\//g, '\\')
            : targetPath.replace(/\\/g, '/')
        },
        { ...result, filePath: path.join(rootPath, 'packages/peer', caller) }
      ],
      sourceCoverage: { status: 'current', checkedFiles: 2, skippedFiles: 0 }
    });
    const context: ToolContext = {
      rootPath,
      paths,
      indexState: { status: 'ready' },
      performIndexing() {}
    };

    const compact = await handle({ query: 'appConfig', limit: 2 }, context);
    const full = await handle(
      { query: 'appConfig', limit: 2, mode: 'full', intent: 'edit' },
      context
    );
    const compactPayload: SearchResponse = JSON.parse(compact.content?.[0]?.text ?? 'null');
    const fullPayload: SearchResponse = JSON.parse(full.content?.[0]?.text ?? 'null');

    expect(compactPayload.results[0].importedByCount).toBe(1);
    expect(fullPayload.results[0]).toMatchObject({
      relationships: { importedByCount: 1 },
      hints: { callers: [caller] }
    });
    expect(fullPayload.preflight?.impact).toEqual({
      coverage: '0/1 callers in results',
      files: [caller, entry],
      details: [
        { file: caller, line: 4, hop: 1 },
        { file: entry, line: 7, hop: 2 }
      ]
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
