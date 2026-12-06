import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makePaths } from '../../src/project-state.js';
import { handle as remember } from '../../src/tools/remember.js';
import type { ToolContext, ToolResponse } from '../../src/tools/types.js';

function payload(response: ToolResponse): Record<string, unknown> {
  return JSON.parse(response.content![0].text) as Record<string, unknown>;
}

describe('MCP memory input validation', () => {
  let root: string;
  let ctx: ToolContext;
  const validMemory = {
    type: 'decision',
    category: 'testing',
    memory: 'Run the test suite',
    reason: 'Catch regressions'
  };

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

  it.each([
    ['missing reason', { ...validMemory, reason: undefined }],
    ['empty memory', { ...validMemory, memory: '   ' }],
    ['non-string memory', { ...validMemory, memory: 42 }],
    ['empty reason', { ...validMemory, reason: '' }],
    ['unknown type', { ...validMemory, type: 'typo' }],
    ['unknown category', { ...validMemory, category: 'typo' }]
  ])('rejects %s without changing stored memories', async (_name, args) => {
    await remember(validMemory, ctx);
    const before = await fs.readFile(ctx.paths.memory, 'utf8');
    const response = await remember(args, ctx);
    expect(response.isError).toBe(true);
    expect(payload(response).status).toBe('error');
    expect(payload(response).message).toMatch(/Invalid params/);
    expect(await fs.readFile(ctx.paths.memory, 'utf8')).toBe(before);
  });

  it('rejects an invalid first memory without creating the memory file', async () => {
    const response = await remember({}, ctx);
    expect(response.isError).toBe(true);
    await expect(fs.stat(ctx.paths.memory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps valid and duplicate memory writes working', async () => {
    expect(payload(await remember(validMemory, ctx)).status).toBe('success');
    expect(payload(await remember({ ...validMemory, type: undefined }, ctx)).status).toBe('info');
  });
});
