import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CodebaseIndexer } from '../../src/core/indexer.js';
import { CodebaseSearcher } from '../../src/core/search.js';
import { registerHandlers } from '../../src/index.js';
import * as memoryStore from '../../src/memory/store.js';
import { makePaths, removeProject } from '../../src/project-state.js';
import { createServer } from '../../src/server/factory.js';
import { dispatchTool } from '../../src/tools/index.js';
import type { ToolContext, ToolResponse } from '../../src/tools/types.js';

const memory = {
  type: 'convention',
  category: 'testing',
  memory: 'Use temporary directories for filesystem tests',
  reason: 'Keep test data isolated'
};

function expectToolError(result: ToolResponse, message: string) {
  expect(JSON.parse(result.content?.[0]?.text ?? '{}')).toMatchObject({ status: 'error', message });
  expect(result.isError).toBe(true);
}

function expectToolSuccess(result: ToolResponse) {
  expect(JSON.parse(result.content?.[0]?.text ?? '{}')).toMatchObject({ status: 'success' });
  expect(result).not.toHaveProperty('isError');
}

describe('MCP tool error flags', () => {
  let ctx: ToolContext;

  beforeEach(async () => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-tool-errors-'));
    ctx = {
      rootPath,
      paths: makePaths(rootPath),
      indexState: { status: 'ready' },
      performIndexing: () => undefined
    };
    await fs.mkdir(ctx.paths.baseDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await removeProject(ctx.rootPath);
    await fs.rm(ctx.rootPath, { recursive: true, force: true });
  });

  it('flags a failed remember write', async () => {
    await fs.mkdir(ctx.paths.memory);
    expectToolError(await dispatchTool('remember', memory, ctx), 'Failed to record memory.');
  });

  it('omits the flag when remember writes successfully', async () => {
    expectToolSuccess(await dispatchTool('remember', memory, ctx));
  });

  it('flags a get_memory retrieval failure', async () => {
    // The store treats ordinary file read errors as empty memory.
    vi.spyOn(memoryStore, 'readMemoriesFile').mockRejectedValueOnce(new Error('read failed'));
    expectToolError(await dispatchTool('get_memory', {}, ctx), 'Failed to retrieve memories.');
  });

  it('omits the flag when get_memory returns memories', async () => {
    await fs.writeFile(
      ctx.paths.memory,
      JSON.stringify([{ ...memory, id: 'testing-memory', date: new Date().toISOString() }])
    );
    const result = await dispatchTool('get_memory', {}, ctx);
    expectToolSuccess(result);
    expect(JSON.parse(result.content?.[0]?.text ?? '{}')).toMatchObject({ count: 1 });
  });

  it('flags an unreadable intelligence file in get_team_patterns', async () => {
    expectToolError(
      await dispatchTool('get_team_patterns', {}, ctx),
      'Failed to load team patterns'
    );
  });

  it('omits the flag when get_team_patterns returns patterns', async () => {
    await fs.writeFile(ctx.paths.intelligence, JSON.stringify({ patterns: {} }));
    expectToolSuccess(await dispatchTool('get_team_patterns', {}, ctx));
  });

  it('flags a missing file graph in detect_circular_dependencies', async () => {
    await fs.writeFile(ctx.paths.intelligence, '{}');
    expectToolError(
      await dispatchTool('detect_circular_dependencies', {}, ctx),
      'Internal file graph not found. Please run refresh_index to rebuild the index with cycle detection support.'
    );
  });

  it('flags a failed file graph read in detect_circular_dependencies', async () => {
    expectToolError(
      await dispatchTool('detect_circular_dependencies', {}, ctx),
      'Failed to detect circular dependencies. Run indexing first.'
    );
  });

  it('omits the flag when detect_circular_dependencies analyzes a graph', async () => {
    await fs.writeFile(
      ctx.paths.intelligence,
      JSON.stringify({ internalFileGraph: { imports: { 'src/a.ts': ['src/b.ts'] }, exports: {} } })
    );
    expectToolSuccess(await dispatchTool('detect_circular_dependencies', {}, ctx));
  });

  it('flags search_codebase when indexing failed without a committed index', async () => {
    ctx.indexState = { status: 'error', error: 'build failed' };
    expectToolError(
      await dispatchTool('search_codebase', { query: 'example' }, ctx),
      'Indexing failed: build failed'
    );
  });

  it('omits the flag when search_codebase completes', async () => {
    vi.spyOn(CodebaseSearcher.prototype, 'searchWithCoverage').mockResolvedValueOnce({
      results: [],
      sourceCoverage: { status: 'current', checkedFiles: 0, skippedFiles: 0 }
    });
    expectToolSuccess(await dispatchTool('search_codebase', { query: 'example' }, ctx));
  });

  it('flags the shared MCP response when an index failure blocks tool dispatch', async () => {
    await fs.writeFile(path.join(ctx.rootPath, 'package.json'), '{}');
    vi.spyOn(CodebaseIndexer.prototype, 'index').mockRejectedValue(new Error('build failed'));
    const server = createServer({ name: 'tool-error-test', version: '1' }, registerHandlers);
    const client = new Client({ name: 'tool-error-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({
        name: 'search_codebase',
        arguments: { project_directory: ctx.rootPath, query: 'example' }
      });
      const [content] = z
        .array(z.object({ type: z.literal('text'), text: z.string() }))
        .parse(result.content);
      expect(JSON.parse(content.text)).toMatchObject({
        status: 'error',
        message: 'Indexer error: build failed',
        project: { indexStatus: 'error' }
      });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
