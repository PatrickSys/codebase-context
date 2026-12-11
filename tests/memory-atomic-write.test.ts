import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { handleMemoryCli } from '../src/cli-memory.js';

it('preserves existing memory when a new entry cannot finish writing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-memory-partial-'));
  const memoryPath = path.join(root, '.codebase-context', 'memory.json');
  vi.stubEnv('CODEBASE_ROOT', root);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const writeFile = fs.writeFile.bind(fs);
  const write = vi.spyOn(fs, 'writeFile');
  const add = (memory: string) =>
    handleMemoryCli([
      'add',
      '--category',
      'tooling',
      '--memory',
      memory,
      '--reason',
      'CI consistency',
      '--json'
    ]);

  try {
    await add('Use pnpm for workspace installs');
    const original = await fs.readFile(memoryPath, 'utf8');

    write.mockImplementationOnce(async (target, _content, options) => {
      await writeFile(target, '[', options);
      throw Object.assign(new Error('simulated disk full after partial write'), { code: 'ENOSPC' });
    });

    await expect(add('Use Vitest for workspace tests')).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await fs.readFile(memoryPath, 'utf8')).toBe(original);

    await add('Use Vitest for workspace tests');
    expect(JSON.parse(await fs.readFile(memoryPath, 'utf8'))).toMatchObject([
      { memory: 'Use pnpm for workspace installs' },
      { memory: 'Use Vitest for workspace tests' }
    ]);
  } finally {
    write.mockRestore();
    log.mockRestore();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});
