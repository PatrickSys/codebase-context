import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { appendMemoryFile, readMemoriesFile, removeMemory } from '../src/memory/store.js';
import type { Memory } from '../src/types/index.js';

const memory: Memory = {
  id: 'new',
  type: 'decision',
  category: 'testing',
  memory: 'Keep integration fixtures small',
  reason: 'Reduce setup time',
  date: '2026-01-02'
};
const damaged = Buffer.from('[\n{"id":"interrupted"');
let root: string;
let memoryPath: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'cbc-memory-damaged-'));
  memoryPath = path.join(root, 'memory.json');
  await fs.writeFile(memoryPath, damaged);
});

afterEach(async () => {
  await fs.rm(root, { force: true, recursive: true });
});

it('rejects an append to a damaged memory file and preserves its bytes', async () => {
  const [result] = await Promise.allSettled([appendMemoryFile(memoryPath, memory)]);

  expect(await fs.readFile(memoryPath)).toEqual(damaged);
  expect(result.status).toBe('rejected');
});

it('rejects an append that would make a valid store unreadable', async () => {
  const contents = JSON.stringify([memory]);
  await fs.writeFile(memoryPath, contents);
  await expect(
    appendMemoryFile(memoryPath, { ...memory, id: 'other', scope: { kind: 'file', file: ' ' } })
  ).rejects.toThrow(/invalid.*scope/i);
  expect(await fs.readFile(memoryPath, 'utf8')).toBe(contents);
});

it('reports not_found for a remove on a damaged memory file and preserves its bytes', async () => {
  await expect(removeMemory(memoryPath, 'interrupted')).resolves.toEqual({ status: 'not_found' });
  expect(await fs.readFile(memoryPath)).toEqual(damaged);
});

it('continues the same queue after an append rejects and saves once the file is repaired', async () => {
  const [append, remove] = await Promise.allSettled([
    appendMemoryFile(memoryPath, memory),
    removeMemory(memoryPath, 'interrupted')
  ]);

  expect(append.status).toBe('rejected');
  expect(remove).toEqual({ status: 'fulfilled', value: { status: 'not_found' } });

  await fs.writeFile(memoryPath, '[]');
  await expect(appendMemoryFile(memoryPath, memory)).resolves.toEqual({ status: 'added', memory });
  expect(await readMemoriesFile(memoryPath)).toEqual([memory]);
});
