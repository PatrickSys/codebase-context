import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JsonSchemaType } from '@modelcontextprotocol/sdk/validation';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CodebaseIndexer } from '../../src/core/indexer.js';
import { CodebaseSearcher } from '../../src/core/search.js';
import { registerHandlers } from '../../src/index.js';
import * as memoryStore from '../../src/memory/store.js';
import { makePaths, removeProject } from '../../src/project-state.js';
import { createServer } from '../../src/server/factory.js';
import { dispatchTool, TOOLS } from '../../src/tools/index.js';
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

  it('rejects an empty reason before writing and accepts the next valid memory', async () => {
    const invalid = {
      type: 'decision',
      category: 'tooling',
      memory: 'Use pnpm for all package installs',
      reason: ''
    };
    const result = await dispatchTool('remember', invalid, ctx);
    expectToolError(result, 'Failed to record memory.');
    expect(result.content?.[0].text).toContain('reason');
    await expect(fs.stat(ctx.paths.memory)).rejects.toMatchObject({ code: 'ENOENT' });
    const read = await dispatchTool('get_memory', {}, ctx);
    expect(JSON.parse(read.content?.[0].text ?? '{}')).toMatchObject({ count: 0 });

    const next = { ...invalid, memory: 'Run lint before local commits', reason: 'Avoid drift' };
    expectToolSuccess(await dispatchTool('remember', next, ctx));
    const saved = await dispatchTool('get_memory', {}, ctx);
    expect(JSON.parse(saved.content?.[0].text ?? '{}')).toMatchObject({
      count: 1,
      memories: [next]
    });
  });

  it.each([{ reason: '  ' }, { memory: '' }, { memory: 42 }, { reason: null }])(
    'rejects invalid memory fields before saving %j',
    async (fields) => {
      const result = await dispatchTool('remember', { ...memory, ...fields }, ctx);
      expectToolError(result, 'Failed to record memory.');
      await expect(fs.stat(ctx.paths.memory)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  );

  it('preserves a previously acknowledged empty reason across a later write', async () => {
    const previous = {
      id: 'existing',
      type: 'decision',
      category: 'tooling',
      memory: 'Use pnpm for all package installs',
      reason: '',
      date: '2026-01-02'
    };
    await fs.writeFile(ctx.paths.memory, JSON.stringify([previous]));
    const read = await dispatchTool('get_memory', {}, ctx);
    expect(JSON.parse(read.content?.[0].text ?? '{}')).toMatchObject({ memories: [previous] });
    expectToolSuccess(await dispatchTool('remember', memory, ctx));
    expect(JSON.parse(await fs.readFile(ctx.paths.memory, 'utf8'))).toMatchObject([
      previous,
      memory
    ]);
  });

  it('allows an unused empty symbol in the advertised file scope and saves the file', async () => {
    const args = {
      type: 'decision',
      category: 'tooling',
      memory: 'Use pnpm',
      reason: 'Keep installs consistent',
      scope: { kind: 'file', file: 'src/a.ts', symbol: '' }
    };
    const schema = TOOLS.find((tool) => tool.name === 'remember')?.inputSchema;
    const validate = new AjvJsonSchemaValidator().getValidator(schema as JsonSchemaType);
    expect(validate(args).valid).toBe(true);
    expect(validate({ ...args, scope: { kind: 'global', file: '', symbol: '' } }).valid).toBe(true);
    for (const scope of [
      { kind: 'file', file: ' ' },
      { kind: 'symbol', file: '', symbol: 'Store' },
      { kind: 'symbol', file: 'src/a.ts', symbol: ' ' },
      { kind: 'symbol', file: 'src/a.ts' }
    ]) {
      expect(validate({ ...args, scope }).valid).toBe(false);
    }

    expectToolSuccess(await dispatchTool('remember', args, ctx));
    const [saved] = JSON.parse(await fs.readFile(ctx.paths.memory, 'utf8'));
    expect(saved.id).toBe('b96461771915');
    expect(saved.scope).toEqual({ kind: 'file', file: 'src/a.ts' });
  });

  it('rejects a symbol scope without a symbol instead of saving a global memory', async () => {
    const args = {
      type: 'decision',
      category: 'tooling',
      memory: 'Always use injected access for storage',
      reason: 'Keep tests isolated',
      scope: { kind: 'symbol', file: 'src/store.service.ts' }
    };
    const result = await dispatchTool('remember', args, ctx);
    expectToolError(result, 'Failed to record memory.');
    expect(JSON.parse(result.content?.[0].text ?? '{}').error).toMatch(/requires.*symbol/i);
    await expect(fs.stat(ctx.paths.memory)).rejects.toMatchObject({ code: 'ENOENT' });
    const read = await dispatchTool('get_memory', {}, ctx);
    expect(JSON.parse(read.content?.[0].text ?? '{}')).toMatchObject({ count: 0, memories: [] });
  });

  it.each([null, {}, { kind: 'file', file: './' }, { kind: 'symbol', file: 'a', symbol: ' ' }])(
    'rejects invalid scope %j even when the global memory already exists',
    async (scope) => {
      expectToolSuccess(
        await dispatchTool('remember', { ...memory, scope: { kind: 'global' } }, ctx)
      );
      const original = await fs.readFile(ctx.paths.memory);
      const result = await dispatchTool('remember', { ...memory, scope }, ctx);
      expectToolError(result, 'Failed to record memory.');
      expect(await fs.readFile(ctx.paths.memory)).toEqual(original);
    }
  );

  it('keeps global, file and symbol scopes distinct on readback', async () => {
    const file = 'src/store.service.ts';
    const scopes = [
      { kind: 'global' },
      { kind: 'file', file },
      { kind: 'symbol', file, symbol: 'StoreService' }
    ];
    for (const scope of scopes) {
      expectToolSuccess(await dispatchTool('remember', { ...memory, scope }, ctx));
    }
    const read = await dispatchTool('get_memory', {}, ctx);
    expect(JSON.parse(read.content?.[0].text ?? '{}')).toMatchObject({
      count: 3,
      memories: scopes.map((scope) => ({ ...memory, scope }))
    });
  });

  it.each([
    { scope: { kind: 'file', file: './././src/a.ts' }, id: '1994649209a2' },
    { scope: { kind: 'symbol', file: './././src/a.ts', symbol: 'Store' }, id: '489331d345ea' }
  ])(
    'deduplicates a 2.3.0 $scope.kind scope with repeated path prefixes',
    async ({ scope, id }) => {
      const args = {
        type: 'decision',
        category: 'tooling',
        memory: 'Run lint before local commits',
        reason: 'Avoid drift',
        scope
      };
      // The 2.3.0 writer saved ././src/a.ts and hashed ./src/a.ts.
      const previous = {
        ...args,
        id,
        date: '2026-01-02T00:00:00.000Z',
        scope: { ...scope, file: '././src/a.ts' }
      };
      await fs.writeFile(ctx.paths.memory, JSON.stringify([previous]));
      const retry = await dispatchTool('remember', args, ctx);
      expect(JSON.parse(retry.content?.[0].text ?? '{}')).toMatchObject({
        status: 'info',
        message: 'This memory was already recorded.',
        memory: previous
      });
      expect(JSON.parse(await fs.readFile(ctx.paths.memory, 'utf8'))).toEqual([previous]);

      const distinct = { ...args, scope: { ...scope, file: 'src/a.ts' } };
      expectToolSuccess(await dispatchTool('remember', distinct, ctx));
      const read = await dispatchTool('get_memory', {}, ctx);
      expect(JSON.parse(read.content?.[0].text ?? '{}')).toMatchObject({
        count: 2,
        memories: [previous, distinct]
      });
    }
  );

  it('keeps an acknowledged file scope readable across later appends', async () => {
    const args = {
      type: 'decision',
      category: 'tooling',
      memory: 'Use pnpm',
      reason: 'Keep installs consistent',
      scope: { kind: 'file', file: './ ./' }
    };
    const saved = { ...args, id: '7e7e3d901eb3', scope: { kind: 'file', file: ' ./' } };
    expectToolSuccess(await dispatchTool('remember', args, ctx));
    const read = await dispatchTool('get_memory', {}, ctx);
    expectToolSuccess(read);
    expect(JSON.parse(read.content?.[0].text ?? '{}')).toMatchObject({
      count: 1,
      memories: [saved]
    });

    expectToolSuccess(await dispatchTool('remember', memory, ctx));
    const retry = await dispatchTool('remember', args, ctx);
    expect(JSON.parse(retry.content?.[0].text ?? '{}')).toMatchObject({
      status: 'info',
      memory: saved
    });
    const after = await dispatchTool('get_memory', {}, ctx);
    expect(JSON.parse(after.content?.[0].text ?? '{}')).toMatchObject({
      status: 'success',
      count: 2,
      memories: [saved, memory]
    });
  });

  it('reads and appends after 2.3.0 rewrote an acknowledged scope to an empty path', async () => {
    const first = {
      type: 'decision',
      category: 'tooling',
      memory: 'Use pnpm',
      reason: 'Keep installs consistent'
    };
    const second = {
      type: 'decision',
      category: 'tooling',
      memory: 'Run lint before local commits',
      reason: 'Avoid drift'
    };
    const firstSaved = { ...first, id: '7e7e3d901eb3', date: '2026-01-02T00:00:00.000Z' };
    const secondSaved = { ...second, id: '049d9228b8df', date: '2026-01-03T00:00:00.000Z' };
    // In 2.3.0 the first write saved " ./". Reading it during the second write erased the path.
    const contents = JSON.stringify([
      { ...firstSaved, scope: { kind: 'file', file: '' } },
      secondSaved
    ]);
    await fs.writeFile(ctx.paths.memory, contents);

    const read = await dispatchTool('get_memory', {}, ctx);
    expectToolSuccess(read);
    expect(JSON.parse(read.content?.[0].text ?? '{}')).toMatchObject({
      count: 2,
      memories: [firstSaved, secondSaved]
    });

    const retry = await dispatchTool(
      'remember',
      { ...first, scope: { kind: 'file', file: './ ./' } },
      ctx
    );
    expect(JSON.parse(retry.content?.[0].text ?? '{}')).toMatchObject({
      status: 'info',
      message: 'This memory was already recorded.',
      memory: firstSaved
    });
    expect(await fs.readFile(ctx.paths.memory, 'utf8')).toBe(contents);

    expectToolSuccess(await dispatchTool('remember', memory, ctx));
    const after = await dispatchTool('get_memory', {}, ctx);
    expectToolSuccess(after);
    expect(JSON.parse(after.content?.[0].text ?? '{}')).toMatchObject({
      count: 3,
      memories: [firstSaved, secondSaved, memory]
    });
    expect(JSON.parse(await fs.readFile(ctx.paths.memory, 'utf8'))).toEqual([
      firstSaved,
      secondSaved,
      expect.objectContaining(memory)
    ]);
  });

  it('does not read an incomplete stored scope as global', async () => {
    const entry = {
      ...memory,
      id: 'existing',
      date: '2026-01-02',
      scope: { kind: 'symbol', file: 'src/store.service.ts' }
    };
    await fs.writeFile(ctx.paths.memory, JSON.stringify([entry]));
    expectToolError(await dispatchTool('get_memory', {}, ctx), 'Failed to retrieve memories.');
    expectToolError(await dispatchTool('remember', memory, ctx), 'Failed to record memory.');
    expect(await fs.readFile(ctx.paths.memory, 'utf8')).toEqual(JSON.stringify([entry]));
  });

  it('flags a get_memory retrieval failure', async () => {
    vi.spyOn(memoryStore, 'readMemoriesFile').mockRejectedValueOnce(new Error('read failed'));
    expectToolError(await dispatchTool('get_memory', {}, ctx), 'Failed to retrieve memories.');
  });

  it.each([
    ['[{"id":', /invalid JSON/i],
    ['{}', /array/i],
    ['[{"id":"incomplete"}]', /invalid entry/i]
  ] as const)('reports a damaged memory file to get_memory for %s', async (contents, error) => {
    await fs.writeFile(ctx.paths.memory, contents);
    const result = await dispatchTool('get_memory', {}, ctx);
    expectToolError(result, 'Failed to retrieve memories.');
    expect(JSON.parse(result.content?.[0].text ?? '{}').error).toMatch(error);
    expectToolError(await dispatchTool('remember', memory, ctx), 'Failed to record memory.');
    expect(await fs.readFile(ctx.paths.memory, 'utf8')).toBe(contents);
  });

  it('distinguishes a missing memory file from a read failure', async () => {
    const empty = await dispatchTool('get_memory', {}, ctx);
    expectToolSuccess(empty);
    expect(JSON.parse(empty.content?.[0].text ?? '{}')).toMatchObject({ memories: [], count: 0 });

    await fs.mkdir(ctx.paths.memory);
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
