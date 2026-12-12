import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { MANIFEST_FILENAME } from '../src/constants/codebase-context.js';
import { buildSearchFixture } from './helpers/source-snapshot.js';
import { getToolCallHandler } from './test-helpers.js';

async function writeProjectSource(
  rootPath: string,
  relativePath: string,
  content: string
): Promise<string> {
  const absolutePath = path.join(rootPath, relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content, 'utf-8');
  return absolutePath;
}

describe('get_symbol_references MCP tool', () => {
  let tempRoot: string | null = null;
  let originalArgv: string[] | null = null;
  let originalEnvRoot: string | undefined;

  beforeEach(async () => {
    vi.resetModules();

    originalArgv = [...process.argv];
    originalEnvRoot = process.env.CODEBASE_ROOT;

    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codebase-context-symbol-refs-'));
    process.env.CODEBASE_ROOT = tempRoot;
    process.argv[2] = tempRoot;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const { clearProjects } = await import('../src/project-state.js');
    await clearProjects();
    if (originalArgv) {
      process.argv = originalArgv;
    }

    if (originalEnvRoot === undefined) {
      delete process.env.CODEBASE_ROOT;
    } else {
      process.env.CODEBASE_ROOT = originalEnvRoot;
    }

    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
      tempRoot = null;
    }
  });

  it('registers get_symbol_references in TOOLS', async () => {
    const { TOOLS } = await import('../src/index.js');
    expect(TOOLS.some((tool) => tool.name === 'get_symbol_references')).toBe(true);
  });

  it('marks a manifest-listed source integrity failure after startup as an MCP error', async () => {
    if (!tempRoot) throw new Error('tempRoot not initialized');

    const { server } = await import('../src/index.js');
    const { CodebaseIndexer } = await import('../src/core/indexer.js');
    const sourcePath = await writeProjectSource(
      tempRoot,
      'src/a.ts',
      'export const alpha = 1;\nconsole.log(alpha);\n'
    );
    await new CodebaseIndexer({ rootPath: tempRoot }).index();
    const callTool = getToolCallHandler(server);
    const ready = await callTool({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_indexing_status', arguments: {} }
    });
    expect(JSON.parse(ready.content[0].text)).toMatchObject({ status: 'ready' });
    // Replace the source after the gate admits the read. An earlier unlink can
    // legitimately reach the watcher first and trigger a refresh instead.
    const references = await import('../src/core/symbol-references.js');
    const find = references.findSymbolReferences;
    vi.spyOn(references, 'findSymbolReferences').mockImplementationOnce(async (...args) => {
      await fs.unlink(sourcePath);
      await fs.mkdir(sourcePath);
      return find(...args);
    });

    const response = await callTool({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_symbol_references', arguments: { symbol: 'alpha' } }
    });

    expect(response.isError).toBe(true);
    const payload = JSON.parse(response.content[0].text) as {
      status: string;
      message: string;
    };
    expect(payload.status).toBe('error');
    expect(payload.message).toContain('src/a.ts');
  });

  it('returns usageCount and top usages from keyword index', async () => {
    if (!tempRoot) {
      throw new Error('tempRoot not initialized');
    }

    const sourceA = 'export function alpha() {\n  return beta(alpha);\n}\n';
    const sourceB = 'const beta = alpha + 1;\n';
    await writeProjectSource(tempRoot, 'src/a.ts', sourceA);
    await writeProjectSource(tempRoot, 'src/b.ts', sourceB);
    await buildSearchFixture(tempRoot);

    const { server } = await import('../src/index.js');
    const handler = getToolCallHandler(server);

    const response = await handler({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_symbol_references',
        arguments: {
          symbol: 'alpha',
          limit: 2
        }
      }
    });

    const payload = JSON.parse(response.content[0].text);
    expect(payload.status).toBe('success');
    expect(payload.usageCount).toBeGreaterThan(0);
    expect(payload.usages.length).toBeLessThanOrEqual(2);
    expect(payload.confidence).toBe('syntactic');
    expect(typeof payload.isComplete).toBe('boolean');
    expect(payload.coverage).toMatchObject({
      candidateFiles: 2,
      sourcesRead: 2,
      filesUnavailable: 0
    });

    for (const usage of payload.usages) {
      expect(usage.file).toBeTypeOf('string');
      expect(usage.line).toBeTypeOf('number');
      expect(usage.preview).toBeTypeOf('string');
      expect(usage.preview.length).toBeGreaterThan(0);
    }
  });

  it('returns a structured full-reindex error when the reference manifest is missing', async () => {
    if (!tempRoot) {
      throw new Error('tempRoot not initialized');
    }

    const { ctxDir } = await buildSearchFixture(tempRoot);
    await fs.unlink(path.join(ctxDir, MANIFEST_FILENAME));

    const { handle } = await import('../src/tools/get-symbol-references.js');
    const { makePaths } = await import('../src/project-state.js');
    const direct = await handle(
      { symbol: 'alpha' },
      {
        rootPath: tempRoot,
        paths: makePaths(tempRoot),
        indexState: { status: 'ready' },
        performIndexing: () => undefined
      }
    );
    expect(direct.isError).toBe(true);
    const reason = /full reindex.*codebase-context reindex without --incremental/i;
    expect(JSON.parse(direct.content?.[0].text ?? '{}')).toMatchObject({
      status: 'error',
      message: expect.stringMatching(reason)
    });

    // The server detects this same failure before dispatch and starts the repair.
    const { server } = await import('../src/index.js');
    const handler = getToolCallHandler(server);
    const response = await handler({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_symbol_references', arguments: { symbol: 'alpha' } }
    });

    expect(JSON.parse(response.content[0].text)).toMatchObject({
      status: 'indexing',
      index: { action: 'rebuild-started', reason: expect.stringMatching(reason) }
    });
    await expect
      .poll(async () => {
        const status = await handler({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'get_indexing_status', arguments: {} }
        });
        return JSON.parse(status.content[0].text).status;
      })
      .toBe('ready');
  });

  it('excludes comment and string matches when file exists and Tree-sitter is supported', async () => {
    if (!tempRoot) {
      throw new Error('tempRoot not initialized');
    }

    const srcDir = path.join(tempRoot, 'src');
    await fs.mkdir(srcDir, { recursive: true });
    const filePath = path.join(srcDir, 'example.ts');
    const fileContent = [
      'const alpha = 1;',
      '// alpha only in comment',
      'console.log(alpha);',
      'const s = "alpha";'
    ].join('\n');
    await fs.writeFile(filePath, fileContent, 'utf-8');

    await buildSearchFixture(tempRoot);

    const { server } = await import('../src/index.js');
    const handler = getToolCallHandler(server);

    const response = await handler({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_symbol_references',
        arguments: {
          symbol: 'alpha',
          limit: 10
        }
      }
    });

    const payload = JSON.parse(response.content[0].text) as unknown as {
      status: string;
      usageCount: number;
      usages: Array<{ file: string; line: number }>;
    };
    expect(payload.status).toBe('success');
    expect(payload.usageCount).toBe(2);
    expect(payload.usages.length).toBe(2);
    expect(payload.usages.every((usage) => usage.file === 'src/example.ts')).toBe(true);
    const lines = payload.usages.map((usage) => usage.line).sort((a, b) => a - b);
    expect(lines).toEqual([1, 3]);
  });

  it('isComplete is true when results are less than limit', async () => {
    if (!tempRoot) {
      throw new Error('tempRoot not initialized');
    }

    const source = 'export function alpha() {\n  return alpha;\n}\n';
    await writeProjectSource(tempRoot, 'src/test.ts', source);
    await buildSearchFixture(tempRoot);

    const { server } = await import('../src/index.js');
    const handler = getToolCallHandler(server);

    const response = await handler({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_symbol_references',
        arguments: {
          symbol: 'alpha',
          limit: 10
        }
      }
    });

    const payload = JSON.parse(response.content[0].text);
    expect(payload.status).toBe('success');
    expect(payload.isComplete).toBe(true);
    expect(payload.usageCount).toBeLessThan(10);
  });

  it('isComplete is false when results equal or exceed limit', async () => {
    if (!tempRoot) {
      throw new Error('tempRoot not initialized');
    }

    // Create a chunk with many matches
    const content = 'foo foo foo foo foo foo foo foo foo foo foo';
    await writeProjectSource(tempRoot, 'src/test.ts', content);
    await buildSearchFixture(tempRoot);

    const { server } = await import('../src/index.js');
    const handler = getToolCallHandler(server);

    const response = await handler({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_symbol_references',
        arguments: {
          symbol: 'foo',
          limit: 5
        }
      }
    });

    const payload = JSON.parse(response.content[0].text);
    expect(payload.status).toBe('success');
    expect(payload.isComplete).toBe(false);
    expect(payload.usageCount).toBeGreaterThanOrEqual(5);
    expect(payload.usages.length).toBeLessThanOrEqual(5);
  });
});
