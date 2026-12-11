import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { inspectIndexDiskState } from '../src/core/index-generation.js';
import { makePaths } from '../src/project-state.js';
import { handle as getMemory } from '../src/tools/get-memory.js';
import { handle as remember } from '../src/tools/remember.js';
import type { ToolContext } from '../src/tools/types.js';
import type { Memory } from '../src/types/index.js';

const exec = promisify(execFile);
const entrypoint = path.resolve(import.meta.dirname, '../src/index.ts');

function runMemory(root: string, args: string[]) {
  return exec(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), entrypoint, 'memory', ...args, '--json'],
    { cwd: root, env: { ...process.env, CODEBASE_ROOT: root }, timeout: 60_000 }
  );
}

function addMemory(root: string, memory: string) {
  return runMemory(root, [
    'add',
    '--category',
    'architecture',
    '--memory',
    memory,
    '--reason',
    'A synthetic review fixture'
  ]);
}

async function withMemoryProject(test: (root: string, memoryPath: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'cbc-memory-cli-lock-'));
  const { memory } = makePaths(root);
  try {
    await mkdir(path.dirname(memory));
    await test(root, memory);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function addBatch(root: string, memories: string[]) {
  const results = await Promise.allSettled(memories.map((memory) => addMemory(root, memory)));
  return results.map((result, index) => {
    if (result.status === 'rejected') throw result.reason;
    const saved = JSON.parse(result.value.stdout) as { status: string; memory: Memory };
    expect(saved).toMatchObject({ status: 'added', memory: { memory: memories[index] } });
    return saved.memory;
  });
}

it('retains all 16 acknowledged CLI adds across two batches of eight processes', async () => {
  await withMemoryProject(async (root, memoryPath) => {
    const seed = Array.from({ length: 2200 }, (_, index) => ({
      id: `review-seed-${index}`,
      type: 'decision',
      category: 'architecture',
      memory: `Review seed ${index}`,
      reason: 'A synthetic review fixture',
      date: '2026-01-01T00:00:00.000Z'
    }));
    await writeFile(memoryPath, JSON.stringify(seed));
    const input = Array.from({ length: 16 }, (_, index) => `See fixture CLI decision ${index}`);
    const first = await addBatch(root, input.slice(0, 8));
    const second = await addBatch(root, input.slice(8));

    const listed = await runMemory(root, ['list', '--category', 'architecture']);
    const memories = JSON.parse(listed.stdout);
    expect(memories).toHaveLength(2216);
    expect(memories).toEqual(
      expect.arrayContaining([...first, ...second].map((saved) => expect.objectContaining(saved)))
    );
  });
}, 120_000);

it('recovers abandoned memory and recovery locks for concurrent CLI writers', async () => {
  await withMemoryProject(async (root, memoryPath) => {
    const { stdout } = await exec(process.execPath, ['-p', 'process.pid']);
    const deadPid = Number(stdout);
    const deadOwner = { pid: deadPid, id: randomUUID() };
    const lockPath = `${memoryPath}.lock`;
    const lockDir = `${memoryPath}.locks`;
    await mkdir(lockDir);
    await writeFile(lockPath, JSON.stringify(deadOwner));
    await writeFile(path.join(lockDir, `${deadOwner.id}.owner`), JSON.stringify(deadOwner));
    await writeFile(
      path.join(lockDir, `${deadOwner.id}.reap`),
      JSON.stringify({ pid: deadPid, id: randomUUID() })
    );
    expect(await inspectIndexDiskState(root)).toMatchObject({ kind: 'fresh' });

    const saved = await addBatch(root, ['First after recovery', 'Second after recovery']);
    expect(JSON.parse(await readFile(memoryPath, 'utf8'))).toEqual(expect.arrayContaining(saved));
    expect(await readdir(lockDir)).toEqual([]);
    await expect(readFile(lockPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
}, 60_000);

it('reports a CLI add failure when a live memory writer holds the lock', async () => {
  await withMemoryProject(async (root, memoryPath) => {
    const owner = JSON.stringify({ pid: process.pid, id: randomUUID() });
    const lockPath = `${memoryPath}.lock`;
    await writeFile(lockPath, owner);

    await expect(addMemory(root, 'Blocked CLI add')).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringContaining('Memory store is busy')
    });
    expect(await readFile(lockPath, 'utf8')).toBe(owner);
    await expect(readFile(memoryPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
}, 30_000);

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
