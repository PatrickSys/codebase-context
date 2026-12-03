import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { makePaths } from '../src/project-state.js';
import { handle as getMemory } from '../src/tools/get-memory.js';
import { handle as remember } from '../src/tools/remember.js';
import type { ToolContext } from '../src/tools/types.js';

it('retains every successful remember call made concurrently for the same project', async () => {
  const rootPath = await mkdtemp(path.join(tmpdir(), 'cbc-remember-concurrent-'));
  try {
    const ctx: ToolContext = {
      rootPath,
      paths: makePaths(rootPath),
      indexState: { status: 'idle' },
      performIndexing: () => undefined
    };
    const save = async (memory: string) => {
      const response = await remember(
        { type: 'convention', category: 'testing', memory, reason: 'Keep tests isolated.' },
        ctx
      );
      expect(JSON.parse(response.content?.[0]?.text ?? '{}')).toMatchObject({ status: 'success' });
    };
    const existing = 'Use a fresh fixture for each test';
    const concurrent = Array.from({ length: 8 }, (_, i) => `Keep fixture ${i} local`);
    await save(existing);
    await Promise.all(concurrent.map(save));

    const response = await getMemory({ category: 'testing' }, ctx);
    const payload = JSON.parse(response.content?.[0]?.text ?? '{}');
    expect(payload.count).toBe(9);
    expect(payload.memories.map((entry: { memory: string }) => entry.memory).sort()).toEqual(
      [existing, ...concurrent].sort()
    );
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
});
