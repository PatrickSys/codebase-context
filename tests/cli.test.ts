import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import os from 'os';
import { promises as fs } from 'fs';
import { formatRefs } from '../src/cli-formatters.js';

const toolMocks = vi.hoisted(() => ({
  dispatchTool: vi.fn()
}));

const cliContextMocks = vi.hoisted(() => ({
  loadProjectConfig: vi.fn(),
  indexer: vi.fn()
}));

vi.mock('../src/tools/index.js', () => ({
  dispatchTool: toolMocks.dispatchTool
}));

vi.mock('../src/server/config.js', () => ({
  loadProjectConfig: cliContextMocks.loadProjectConfig
}));

vi.mock('../src/core/indexer.js', () => ({
  CodebaseIndexer: vi.fn().mockImplementation(() => ({
    index: cliContextMocks.indexer,
    getProgress: vi.fn()
  }))
}));

import { handleCliCommand, handleMemoryCli } from '../src/cli.js';

describe('CLI', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let originalEnvRoot: string | undefined;

  beforeEach(() => {
    toolMocks.dispatchTool.mockReset();
    cliContextMocks.loadProjectConfig.mockReset().mockResolvedValue(undefined);
    cliContextMocks.indexer.mockReset().mockResolvedValue({
      indexedFiles: 0,
      totalChunks: 0,
      duration: 0
    });

    originalEnvRoot = process.env.CODEBASE_ROOT;
    delete process.env.CODEBASE_ROOT;

    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((_code?: number): never => {
      throw new Error(`process.exit:${_code ?? ''}`);
    }) as unknown as typeof process.exit);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();

    if (originalEnvRoot === undefined) delete process.env.CODEBASE_ROOT;
    else process.env.CODEBASE_ROOT = originalEnvRoot;
  });

  it('init configures the selected repository without preparing its index', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-init-only-'));
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await handleCliCommand(['init', '--client', 'codex', '--yes', '--root', root]);
      expect(cliContextMocks.indexer).not.toHaveBeenCalled();
      expect(cliContextMocks.loadProjectConfig).not.toHaveBeenCalled();
      expect(await fs.readFile(path.join(root, '.codex', 'config.toml'), 'utf8')).toContain(
        '[mcp_servers.codebase-context]'
      );
    } finally {
      process.exitCode = previousExitCode;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('init keeps a --root= value that itself starts with --', async () => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-init-dashed-'));
    const root = path.join(parent, '--checkout');
    await fs.mkdir(root);
    const previousCwd = process.cwd();
    const previousExitCode = process.exitCode;
    try {
      process.chdir(parent);
      process.exitCode = undefined;
      await handleCliCommand(['init', '--client=codex', '--yes', '--root=--checkout']);
      expect(await fs.readFile(path.join(root, '.codex', 'config.toml'), 'utf8')).toContain(
        '[mcp_servers.codebase-context]'
      );
    } finally {
      process.chdir(previousCwd);
      process.exitCode = previousExitCode;
      await fs.rm(parent, { recursive: true, force: true });
    }
  });

  it('search errors when --query has no value', async () => {
    await expect(handleCliCommand(['search', '--query', '--json'])).rejects.toThrow(
      /process\.exit:1/
    );
    expect(toolMocks.dispatchTool).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it('reindex help returns before context creation, indexing, or dispatch', async () => {
    await handleCliCommand(['reindex', '--help']);

    const output = logSpy.mock.calls.map((call) => String(call[0] ?? '')).join('\n');
    expect(output).toContain('reindex [--incremental]');
    expect(cliContextMocks.loadProjectConfig).not.toHaveBeenCalled();
    expect(cliContextMocks.indexer).not.toHaveBeenCalled();
    expect(toolMocks.dispatchTool).not.toHaveBeenCalled();
  });

  it('read-command help returns before context creation or dispatch', async () => {
    await handleCliCommand(['status', '--help']);

    const output = logSpy.mock.calls.map((call) => String(call[0] ?? '')).join('\n');
    expect(output).toContain('status');
    expect(cliContextMocks.loadProjectConfig).not.toHaveBeenCalled();
    expect(toolMocks.dispatchTool).not.toHaveBeenCalled();
  });

  it('help pins the Codex setup command to the running package version', async () => {
    await handleCliCommand(['--help']);

    const { version } = JSON.parse(
      await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')
    ) as { version: string };
    const output = logSpy.mock.calls.map((call) => String(call[0] ?? '').trim());
    expect(output).toContain(
      `codex mcp add codebase-context -- npx -y codebase-context@${version}`
    );
    expect(output).toContain(
      version.split('+', 1)[0].includes('-') ? 'Codex prerelease setup line:' : 'Codex setup line:'
    );
    expect(cliContextMocks.loadProjectConfig).not.toHaveBeenCalled();
    expect(toolMocks.dispatchTool).not.toHaveBeenCalled();
  });

  it.each([
    { results: [] },
    { results: [{ file: 'src/example.ts:1-3', summary: 'Example', score: 0.2 }] }
  ])('discloses exhausted search coverage with $results.length results', async ({ results }) => {
    toolMocks.dispatchTool.mockResolvedValue({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            status: 'success',
            searchQuality: { status: 'low_confidence', confidence: 0.2 },
            sourceCoverage: {
              status: results.length ? 'partial' : 'no_fresh_results',
              checkedFiles: 30,
              skippedFiles: 0,
              candidateBudgetExhausted: true
            },
            results
          })
        }
      ]
    });

    await handleCliCommand(['search', '--query', 'example']);

    const output = logSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .join('\n')
      .replace(/[│|]/g, '')
      .replace(/\s+/g, ' ');
    expect(output).toContain('checked 30 files');
    expect(output).toContain('Search stopped early');
    expect(output).toContain('candidate budget exhausted');
    expect(output).toContain('narrow the query');
  });

  it('reports skipped search sources without claiming the candidate budget was exhausted', async () => {
    toolMocks.dispatchTool.mockResolvedValue({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            status: 'success',
            searchQuality: { status: 'low_confidence', confidence: 0 },
            sourceCoverage: {
              status: 'partial',
              checkedFiles: 2,
              skippedFiles: 1,
              refreshAction: 'Refresh changed sources, then retry.'
            },
            results: []
          })
        }
      ]
    });

    await handleCliCommand(['search', '--query', 'example']);

    const output = logSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .join('\n')
      .replace(/[│|]/g, '')
      .replace(/\s+/g, ' ');
    expect(output).toContain('checked 2 files, skipped 1');
    expect(output).toContain('Refresh changed sources, then retry.');
    expect(output).not.toContain('Search stopped early');
  });

  it('omits source coverage warnings for current search coverage', async () => {
    toolMocks.dispatchTool.mockResolvedValue({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            status: 'success',
            searchQuality: { status: 'low_confidence', confidence: 0.2 },
            sourceCoverage: { status: 'current', checkedFiles: 2, skippedFiles: 0 },
            results: []
          })
        }
      ]
    });

    await handleCliCommand(['search', '--query', 'example']);

    const output = logSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .join('\n')
      .replace(/[│|]/g, '')
      .replace(/\s+/g, ' ');
    expect(output).not.toContain('Source coverage:');
    expect(output).not.toContain('Search stopped early');
    expect(output).toContain('low confidence');
  });

  it('preserves the raw search coverage response with --json', async () => {
    const payload = {
      status: 'success',
      searchQuality: { status: 'low_confidence', confidence: 0.2 },
      sourceCoverage: {
        status: 'partial',
        checkedFiles: 30,
        skippedFiles: 0,
        candidateBudgetExhausted: true
      },
      results: []
    };
    toolMocks.dispatchTool.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify(payload) }]
    });

    await handleCliCommand(['search', '--query', 'example', '--json']);

    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toEqual(payload);
  });

  it('search dispatches with typed args', async () => {
    toolMocks.dispatchTool.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ ok: true }) }]
    });

    await handleCliCommand([
      'search',
      '--query',
      'foo',
      '--intent',
      'edit',
      '--limit',
      '3',
      '--lang',
      'ts',
      '--framework',
      'angular',
      '--layer',
      'core',
      '--json'
    ]);

    expect(toolMocks.dispatchTool).toHaveBeenCalledTimes(1);
    const [toolName, toolArgs] = toolMocks.dispatchTool.mock.calls[0] ?? [];
    expect(toolName).toBe('search_codebase');
    expect(toolArgs).toEqual({
      query: 'foo',
      includeSnippets: true,
      intent: 'edit',
      limit: 3,
      filters: { language: 'ts', framework: 'angular', layer: 'core' }
    });
  });

  it('search reads --flag=value options instead of dropping them', async () => {
    toolMocks.dispatchTool.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ ok: true }) }]
    });

    await handleCliCommand([
      'search',
      '--query=a=b',
      '--intent=edit',
      '--limit=3',
      '--lang=ts',
      '--json'
    ]);

    expect(toolMocks.dispatchTool).toHaveBeenCalledWith(
      'search_codebase',
      {
        query: 'a=b',
        includeSnippets: true,
        intent: 'edit',
        limit: 3,
        filters: { language: 'ts' }
      },
      expect.objectContaining({ rootPath: expect.any(String) })
    );
  });

  it.each([['--limit=0'], ['--intent=nope'], ['--query=']])(
    'search rejects invalid inline option %s before dispatch',
    async (option) => {
      const args = option.startsWith('--query')
        ? ['search', option]
        : ['search', '--query', 'foo', option];
      await expect(handleCliCommand(args)).rejects.toThrow(/process\.exit:1/);
      expect(toolMocks.dispatchTool).not.toHaveBeenCalled();
    }
  );

  it.each([
    [['--query=--help'], '--help'],
    [['--query=--json'], '--json'],
    [['--query', 'foo', '--extra=--help'], 'foo']
  ])('search keeps option text %j as a value, not as --help or --json', async (args, query) => {
    toolMocks.dispatchTool.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ ok: true }) }]
    });

    await handleCliCommand(['search', ...args]);

    expect(toolMocks.dispatchTool).toHaveBeenCalledWith(
      'search_codebase',
      { query, includeSnippets: true },
      expect.objectContaining({ rootPath: expect.any(String) })
    );
  });

  it('search ignores option-like arguments after --', async () => {
    toolMocks.dispatchTool.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ ok: true }) }]
    });

    await handleCliCommand(['search', '--query', 'foo', '--', '--limit=3']);

    expect(toolMocks.dispatchTool).toHaveBeenCalledWith(
      'search_codebase',
      { query: 'foo', includeSnippets: true },
      expect.objectContaining({ rootPath: expect.any(String) })
    );
  });

  it.each([['--json=false'], ['--json=']])(
    'search rejects a value on the %s switch',
    async (option) => {
      await expect(handleCliCommand(['search', '--query', 'foo', option])).rejects.toThrow(
        /--json takes no value/
      );
      expect(toolMocks.dispatchTool).not.toHaveBeenCalled();
    }
  );

  it.each([['--embeddings='], ['--no-embeddings='], ['--embeddings=true']])(
    'reindex rejects %s instead of switching the embedding mode',
    async (option) => {
      await expect(handleCliCommand(['reindex', option])).rejects.toThrow(/process\.exit:1/);
      expect(cliContextMocks.indexer).not.toHaveBeenCalled();
    }
  );

  it('patterns errors on invalid category', async () => {
    await expect(handleCliCommand(['patterns', '--category', 'nope'])).rejects.toThrow(
      /process\.exit:1/
    );
    expect(toolMocks.dispatchTool).not.toHaveBeenCalled();
  });

  it('relationships follows the existing verified import tool with bounded options', async () => {
    const payload = { status: 'success', paths: [], note: 'Imports never imply runtime calls.' };
    toolMocks.dispatchTool.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify(payload) }]
    });
    await handleCliCommand([
      'relationships',
      '--file',
      'src/session.ts',
      '--direction',
      'incoming',
      '--max-hops',
      '3',
      '--max-nodes',
      '12',
      '--json'
    ]);
    expect(toolMocks.dispatchTool).toHaveBeenCalledWith(
      'get_code_relationships',
      {
        file: 'src/session.ts',
        direction: 'incoming',
        max_hops: 3,
        max_nodes: 12
      },
      expect.objectContaining({ rootPath: expect.any(String) })
    );
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(payload));
  });

  it.each([
    ['--file'],
    ['--file', 'src/a.ts', '--direction', 'callers'],
    ['--file', 'src/a.ts', '--max-hops', '4'],
    ['--file', 'src/a.ts', '--max-hops', '1.5'],
    ['--file', 'src/a.ts', '--max-nodes', '101'],
    ['--file', 'src/a.ts', '--max-nodes', '0']
  ])('rejects invalid relationship options %j before dispatch', async (...args) => {
    await expect(handleCliCommand(['relationships', ...args])).rejects.toThrow(/process\.exit:1/);
    expect(toolMocks.dispatchTool).not.toHaveBeenCalled();
  });

  it('status renders human output (not raw JSON)', async () => {
    const originalAscii = process.env.CODEBASE_CONTEXT_ASCII;
    process.env.CODEBASE_CONTEXT_ASCII = '1';

    try {
      toolMocks.dispatchTool.mockResolvedValue({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'indexing',
              rootPath: '/tmp/repo',
              stats: { indexedFiles: 10, totalChunks: 42, duration: '1.23s', incremental: true },
              progress: { phase: 'embedding', percentage: 60 },
              hint: 'Use refresh_index to manually trigger re-indexing when needed.'
            })
          }
        ]
      });

      await handleCliCommand(['status']);

      const out = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
      expect(out).toMatch(/Index Status/);
      expect(out).toMatch(/\+- Index Status/);
      expect(out).toMatch(/Progress:/);
    } finally {
      if (originalAscii === undefined) delete process.env.CODEBASE_CONTEXT_ASCII;
      else process.env.CODEBASE_CONTEXT_ASCII = originalAscii;
    }
  });

  it('formatting falls back safely on unexpected JSON', async () => {
    toolMocks.dispatchTool.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ foo: 'bar' }) }]
    });

    await handleCliCommand(['search', '--query', 'foo']);
    expect(toolMocks.dispatchTool).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalled();
  });

  it('reports unavailable reference sources and labels lexical fallback uncertainty', () => {
    const result = {
      symbol: 'activeToken',
      usageCount: 1,
      confidence: 'lexical',
      usages: [{ file: 'src/active.ts', line: 1, preview: 'activeToken();' }],
      isComplete: false,
      coverage: { filesUnavailable: 1 }
    };

    formatRefs(result, 'C:/repo');

    const output = logSpy.mock.calls
      .map((call) => String(call[0] ?? ''))
      .join('\n')
      .replace(/\s+/g, ' ');
    expect(output).toContain('incomplete coverage: 1 indexed source unavailable');
    expect(output).not.toContain('results capped at limit');
    expect(output).toContain('lexical');
    expect(output).toContain('Raw-text fallback may match comments or strings.');
  });

  it('retains the limit message when complete reference coverage reaches the limit', () => {
    const result = {
      symbol: 'activeToken',
      usageCount: 10,
      confidence: 'syntactic',
      usages: [{ file: 'src/active.ts', line: 1, preview: 'activeToken();' }],
      isComplete: false,
      coverage: { filesUnavailable: 0 }
    };

    formatRefs(result, 'C:/repo');

    const output = logSpy.mock.calls.map((call) => String(call[0] ?? '')).join('\n');
    expect(output).toContain('results capped at limit');
    expect(output).not.toContain('incomplete coverage');
  });

  it('memory list errors on invalid --type', async () => {
    await expect(handleMemoryCli(['list', '--type', 'nope'])).rejects.toThrow(/process\.exit:1/);
    expect(errorSpy).toHaveBeenCalled();
  });

  it('memory list --json exits with a parse error only when the store is damaged', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-memory-list-'));
    const file = path.join(root, '.codebase-context', 'memory.json');
    process.env.CODEBASE_ROOT = root;
    try {
      await handleMemoryCli(['list', '--json']);
      expect(logSpy).toHaveBeenCalledWith('[]');

      await fs.mkdir(path.dirname(file));
      await fs.writeFile(file, '[{"id":');
      logSpy.mockClear();
      await expect(handleMemoryCli(['list', '--json'])).rejects.toThrow(/process\.exit:1/);
      expect(JSON.parse(logSpy.mock.calls[0][0])).toMatchObject({
        status: 'error',
        message: expect.stringMatching(/invalid JSON/i)
      });
      expect(await fs.readFile(file, 'utf8')).toBe('[{"id":');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('memory add --json reports a blank reason as a JSON error before writing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-memory-add-'));
    process.env.CODEBASE_ROOT = root;
    try {
      await expect(
        handleMemoryCli([
          'add',
          '--type',
          'decision',
          '--category',
          'tooling',
          '--memory',
          'Use pnpm',
          '--reason',
          '  ',
          '--json'
        ])
      ).rejects.toThrow(/process\.exit:1/);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(JSON.parse(logSpy.mock.calls[0][0])).toMatchObject({
        status: 'error',
        message: expect.stringMatching(/reason/i)
      });
      await expect(
        fs.stat(path.join(root, '.codebase-context', 'memory.json'))
      ).rejects.toMatchObject({
        code: 'ENOENT'
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('memory add --json reports a damaged store as a JSON error', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-memory-add-damaged-'));
    const file = path.join(root, '.codebase-context', 'memory.json');
    process.env.CODEBASE_ROOT = root;
    try {
      await fs.mkdir(path.dirname(file));
      await fs.writeFile(file, '[{"id":');

      await expect(
        handleMemoryCli([
          'add',
          '--type',
          'decision',
          '--category',
          'tooling',
          '--memory',
          'Use pnpm',
          '--reason',
          'Keep installs consistent',
          '--json'
        ])
      ).rejects.toThrow(/process\.exit:1/);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(JSON.parse(logSpy.mock.calls[0][0])).toMatchObject({
        status: 'error',
        message: expect.stringMatching(/invalid JSON/i)
      });
      expect(await fs.readFile(file, 'utf8')).toBe('[{"id":');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('memory add and list honor --flag=value options', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-memory-inline-'));
    const originalEnvRoot = process.env.CODEBASE_ROOT;
    process.env.CODEBASE_ROOT = tempDir;

    try {
      logSpy.mockClear();
      await handleMemoryCli([
        'add',
        '--type=gotcha',
        '--category=testing',
        '--memory=Snapshot tests need TZ=UTC',
        '--reason',
        'CI runs in UTC',
        '--json'
      ]);
      const added = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0] ?? '')) as {
        memory: { type: string; category: string; memory: string };
      };
      expect(added.memory).toMatchObject({
        type: 'gotcha',
        category: 'testing',
        memory: 'Snapshot tests need TZ=UTC'
      });

      logSpy.mockClear();
      await handleMemoryCli(['list', '--type=convention', '--json']);
      expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0] ?? ''))).toEqual([]);

      logSpy.mockClear();
      await handleMemoryCli(['list', '--type=gotcha', '--json']);
      expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0] ?? ''))).toHaveLength(1);
    } finally {
      if (originalEnvRoot === undefined) delete process.env.CODEBASE_ROOT;
      else process.env.CODEBASE_ROOT = originalEnvRoot;
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('memory add saves a --memory= value that looks like an option', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-memory-dashed-'));
    const originalEnvRoot = process.env.CODEBASE_ROOT;
    process.env.CODEBASE_ROOT = tempDir;

    try {
      logSpy.mockClear();
      await handleMemoryCli([
        'add',
        '--category',
        'testing',
        '--memory=--help',
        '--reason=--json',
        '--json'
      ]);
      const added = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0] ?? '')) as {
        status: string;
        memory: { memory: string; reason: string };
      };
      expect(added.status).toBe('added');
      expect(added.memory).toMatchObject({ memory: '--help', reason: '--json' });
    } finally {
      if (originalEnvRoot === undefined) delete process.env.CODEBASE_ROOT;
      else process.env.CODEBASE_ROOT = originalEnvRoot;
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('memory remove --json distinguishes a damaged store from a missing id', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-memory-remove-'));
    const file = path.join(root, '.codebase-context', 'memory.json');
    process.env.CODEBASE_ROOT = root;
    try {
      const args = ['remove', 'abc', '--json'];
      await expect(handleMemoryCli(args)).rejects.toThrow(/process\.exit:1/);
      expect(JSON.parse(logSpy.mock.calls[0][0])).toEqual({ status: 'not_found', id: 'abc' });
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, '[{"id":');
      logSpy.mockClear();
      await expect(handleMemoryCli(args)).rejects.toThrow(/process\.exit:1/);
      expect(JSON.parse(logSpy.mock.calls[0][0])).toMatchObject({
        status: 'error',
        message: expect.stringMatching(/invalid JSON/i)
      });
      expect(await fs.readFile(file, 'utf8')).toBe('[{"id":');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('memory remove never takes its id from an option value', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-memory-remove-'));
    const originalEnvRoot = process.env.CODEBASE_ROOT;
    process.env.CODEBASE_ROOT = tempDir;

    const addMemory = async (text: string): Promise<string> => {
      logSpy.mockClear();
      await handleMemoryCli([
        'add',
        '--category',
        'testing',
        '--memory',
        text,
        '--reason',
        'fixture',
        '--json'
      ]);
      const added = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0] ?? '')) as {
        memory: { id: string };
      };
      return added.memory.id;
    };
    const listIds = async (): Promise<string[]> => {
      logSpy.mockClear();
      await handleMemoryCli(['list', '--json']);
      const listed = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0] ?? '')) as Array<{
        id: string;
      }>;
      return listed.map((memory) => memory.id).sort();
    };

    try {
      const first = await addMemory('first memory');
      const second = await addMemory('second memory');
      const both = [first, second].sort();

      // An unknown option on a destructive command is an error, not a guess at the id.
      await expect(
        handleMemoryCli(['remove', `--unknown=${first}`, second, '--json'])
      ).rejects.toThrow(/process\.exit:1/);
      await expect(handleMemoryCli(['remove', '--unknown', first, '--json'])).rejects.toThrow(
        /process\.exit:1/
      );
      // Two ids are ambiguous: remove neither.
      await expect(handleMemoryCli(['remove', first, second, '--json'])).rejects.toThrow(
        /process\.exit:1/
      );
      expect(await listIds()).toEqual(both);

      logSpy.mockClear();
      await handleMemoryCli(['remove', '--json', second]);
      expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0] ?? ''))).toEqual({
        status: 'removed',
        id: second
      });
      expect(await listIds()).toEqual([first]);
    } finally {
      if (originalEnvRoot === undefined) delete process.env.CODEBASE_ROOT;
      else process.env.CODEBASE_ROOT = originalEnvRoot;
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('memory add/remove support --json output', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-memory-json-'));
    const originalEnvRoot = process.env.CODEBASE_ROOT;
    process.env.CODEBASE_ROOT = tempDir;

    try {
      logSpy.mockClear();
      await handleMemoryCli([
        'add',
        '--type',
        'decision',
        '--category',
        'tooling',
        '--memory',
        'Use pnpm, not npm',
        '--reason',
        'Workspace support and speed',
        '--json'
      ]);

      const addedText = String(logSpy.mock.calls.at(-1)?.[0] ?? '');
      const added = JSON.parse(addedText) as { status: string; memory?: { id?: string } };
      expect(added.status).toBe('added');
      const id = added.memory?.id;
      expect(typeof id).toBe('string');

      logSpy.mockClear();
      await handleMemoryCli([
        'add',
        '--type',
        'decision',
        '--category',
        'tooling',
        '--memory',
        'Use pnpm, not npm',
        '--reason',
        'Workspace support and speed',
        '--json'
      ]);
      const dupText = String(logSpy.mock.calls.at(-1)?.[0] ?? '');
      const dup = JSON.parse(dupText) as { status: string };
      expect(dup.status).toBe('duplicate');

      logSpy.mockClear();
      await handleMemoryCli(['remove', String(id), '--json']);
      const removedText = String(logSpy.mock.calls.at(-1)?.[0] ?? '');
      const removed = JSON.parse(removedText) as { status: string; id: string };
      expect(removed).toEqual({ status: 'removed', id });

      logSpy.mockClear();
      await expect(handleMemoryCli(['remove', 'does-not-exist', '--json'])).rejects.toThrow(
        /process\.exit:1/
      );
      const notFoundText = String(logSpy.mock.calls.at(-1)?.[0] ?? '');
      const notFound = JSON.parse(notFoundText) as { status: string; id: string };
      expect(notFound).toEqual({ status: 'not_found', id: 'does-not-exist' });
    } finally {
      if (originalEnvRoot === undefined) delete process.env.CODEBASE_ROOT;
      else process.env.CODEBASE_ROOT = originalEnvRoot;
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
