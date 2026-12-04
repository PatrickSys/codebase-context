import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { handleMemoryCli } from '../src/cli-memory.js';
import { CODEBASE_CONTEXT_DIRNAME, MEMORY_FILENAME } from '../src/constants/codebase-context.js';
import { readMemoriesFile, writeMemoriesFile } from '../src/memory/store.js';
import type { Memory } from '../src/types/index.js';

it('prints remove help without removing the supplied memory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cbc-memory-help-'));
  const memoryPath = join(root, CODEBASE_CONTEXT_DIRNAME, MEMORY_FILENAME);
  const memory: Memory = {
    id: '148ea41aa097',
    type: 'gotcha',
    category: 'tooling',
    memory: 'Use pnpm for workspace installs',
    reason: 'One shared lockfile',
    date: '2026-02-05T10:20:30.000Z'
  };
  vi.stubEnv('CODEBASE_ROOT', root);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

  try {
    await writeMemoriesFile(memoryPath, [memory]);
    await handleMemoryCli(['remove', memory.id, '--help']);

    expect(await readMemoriesFile(memoryPath)).toEqual([memory]);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('Usage: codebase-context memory remove')
    );
  } finally {
    log.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
