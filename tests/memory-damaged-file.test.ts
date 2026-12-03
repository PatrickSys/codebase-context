import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { appendMemoryFile } from '../src/memory/store.js';

it('preserves the team memory file when an append cannot parse it', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'cbc-memory-damaged-'));
  const memoryPath = path.join(root, 'memory.json');
  const damaged = [
    '[',
    '{"id":"existing","type":"decision","category":"testing","memory":"Run offline tests","reason":"Repeatability","date":"2026-01-01"},',
    '{"id":"interrupted"'
  ].join('\n');

  try {
    await fs.writeFile(memoryPath, damaged);
    const [result] = await Promise.allSettled([
      appendMemoryFile(memoryPath, {
        id: 'new',
        type: 'decision',
        category: 'testing',
        memory: 'Keep integration fixtures small',
        reason: 'Reduce setup time',
        date: '2026-01-02'
      })
    ]);

    expect(await fs.readFile(memoryPath, 'utf8')).toBe(damaged);
    expect(result.status).toBe('rejected');
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});
