import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makePaths } from '../../src/project-state.js';
import { handle as patterns } from '../../src/tools/get-team-patterns.js';
import type { ToolContext, ToolResponse } from '../../src/tools/types.js';

function payload(response: ToolResponse): Record<string, unknown> {
  return JSON.parse(response.content![0].text) as Record<string, unknown>;
}

describe('MCP team patterns', () => {
  let root: string;
  let ctx: ToolContext;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-tool-validation-'));
    ctx = {
      rootPath: root,
      paths: makePaths(root),
      indexState: { status: 'idle' },
      performIndexing: () => undefined
    };
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each(['typo', '', 42, null])(
    'rejects invalid pattern category %s before loading an index',
    async (category) => {
      const response = await patterns({ category }, ctx);
      expect(response.isError).toBe(true);
      expect(payload(response).message).toContain('category');
      expect(payload(response).message).toContain('testing');
    }
  );

  it.each([undefined, 'all', 'di', 'state', 'testing', 'libraries'])(
    'accepts pattern category %s',
    async (category) => {
      await fs.mkdir(ctx.paths.baseDir, { recursive: true });
      await fs.writeFile(ctx.paths.intelligence, JSON.stringify({ patterns: {}, goldenFiles: [] }));
      const response = await patterns({ category }, ctx);
      expect(response.isError).not.toBe(true);
      expect(payload(response).status).toBe('success');
    }
  );

  it.each([undefined, 'testing'])(
    'bounds supplementary memories for category %s and points to targeted retrieval',
    async (category) => {
      await fs.mkdir(ctx.paths.baseDir, { recursive: true });
      await fs.writeFile(ctx.paths.intelligence, JSON.stringify({ patterns: {}, goldenFiles: [] }));
      const memories = Array.from({ length: 30 }, (_, i) => ({
        id: String(i),
        type: 'decision',
        category: 'testing',
        memory: `Rule ${i}`,
        reason: 'A testing convention',
        date: new Date(Date.UTC(2026, 0, i + 1)).toISOString()
      }));
      await fs.writeFile(ctx.paths.memory, JSON.stringify(memories));
      const result = payload(await patterns({ category }, ctx));
      expect(result.memories).toEqual(memories.slice(-5).reverse());
      expect(result.memorySummary).toMatchObject({ totalCount: 30, truncated: true });
      expect(JSON.stringify(result.memorySummary)).toContain('get_memory');
      expect(JSON.parse(await fs.readFile(ctx.paths.memory, 'utf8'))).toEqual(memories);
    }
  );

  it('counts only category matches and preserves patterns and examples', async () => {
    await fs.mkdir(ctx.paths.baseDir, { recursive: true });
    await fs.writeFile(
      ctx.paths.intelligence,
      JSON.stringify({
        patterns: { unitTestFramework: { primary: { name: 'vitest', frequency: '100%' } } },
        goldenFiles: [{ file: 'tests/example.ts', patterns: { 'unitTestFramework:vitest': true } }]
      })
    );
    const baseline = payload(await patterns({ category: 'testing' }, ctx));
    const memories = Array.from({ length: 12 }, (_, i) => ({
      id: String(i),
      type: 'decision',
      category: i < 7 ? 'testing' : 'conventions',
      memory: `Rule ${i}`,
      reason: 'A convention',
      date: new Date(Date.UTC(2026, 0, i + 1)).toISOString()
    }));
    await fs.writeFile(ctx.paths.memory, JSON.stringify(memories));
    const result = payload(await patterns({ category: 'testing' }, ctx));
    expect(result.memorySummary).toMatchObject({ totalCount: 7, truncated: true });
    expect(result.memories).toEqual(memories.slice(2, 7).reverse());
    expect(result.patterns).toEqual(baseline.patterns);
    expect(result.goldenFiles).toEqual(baseline.goldenFiles);
  });

  it('keeps a small memory collection complete', async () => {
    await fs.mkdir(ctx.paths.baseDir, { recursive: true });
    await fs.writeFile(ctx.paths.intelligence, JSON.stringify({ patterns: {} }));
    const memories = [
      {
        id: '1',
        type: 'decision',
        category: 'testing',
        memory: 'Run tests',
        reason: 'Catch regressions',
        date: '2026-10-30T00:00:00Z'
      }
    ];
    await fs.writeFile(ctx.paths.memory, JSON.stringify(memories));
    const result = payload(await patterns({}, ctx));
    expect(result.memories).toEqual(memories);
    expect(result.memorySummary).toEqual({ totalCount: 1, truncated: false });
  });
});
