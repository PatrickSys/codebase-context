import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { v7 as uuidv7 } from 'uuid';
import { afterEach, expect, it, vi } from 'vitest';
import { inspectIndexDiskState } from '../src/core/index-generation.js';
import { appendMemoryFile } from '../src/memory/store.js';
import { withMemoryWriteLock } from '../src/memory/write-lock.js';
import { makePaths } from '../src/project-state.js';
import { handle as getMemory } from '../src/tools/get-memory.js';
import { handle as remember } from '../src/tools/remember.js';
import type { ToolContext } from '../src/tools/types.js';
import type { Memory } from '../src/types/index.js';

const exec = promisify(execFile);
const entrypoint = path.resolve(import.meta.dirname, '../src/index.ts');
const sharingErrorCodes = ['EPERM', 'EACCES', 'EBUSY'];
const testMemory: Memory = {
  id: 'memory-lock-sharing-test',
  type: 'decision',
  category: 'architecture',
  memory: 'Keep the memory write on disk',
  reason: 'A synthetic review fixture',
  date: '2026-01-01T00:00:00.000Z'
};

function sharingError(code: string): Error {
  return Object.assign(new Error('simulated file sharing error'), { code });
}

afterEach(() => {
  vi.restoreAllMocks();
});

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

it('gives a waiting writer priority over twelve later arrivals', async () => {
  await withMemoryProject(async (_root, memoryPath) => {
    const staged = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const link = fs.link;
    vi.spyOn(fs, 'link').mockImplementationOnce(async (from, to) => {
      staged.resolve();
      await resume.promise;
      return link(from, to);
    });

    const order: number[] = [];
    const write = (id: number) => withMemoryWriteLock(memoryPath, async () => order.push(id));
    const first = write(0);
    await staged.promise;
    const later = Array.from({ length: 12 }, (_, i) => write(i + 1));
    // Let new writers attempt acquisition while the oldest is between polls.
    await Promise.race([delay(50), ...later]);
    resume.resolve();
    await Promise.all([first, ...later]);
    expect(order[0]).toBe(0);
    expect(order).toHaveLength(13);
    expect(await readdir(`${memoryPath}.locks`)).toEqual([]);
  });
});

it('does not let a leftover staged owner block a free lock', async () => {
  await withMemoryProject(async (_root, memoryPath) => {
    const lockDir = `${memoryPath}.locks`;
    const owner = { pid: process.pid, id: uuidv7() };
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, `${owner.id}.owner`), JSON.stringify(owner));

    await expect(appendMemoryFile(memoryPath, testMemory)).resolves.toMatchObject({
      status: 'added'
    });
    expect(await readdir(lockDir)).toEqual([`${owner.id}.owner`]);
  });
});

it.each(['free lock', 'abandoned lock', 'stalled writers'])(
  'appends past twenty recent staged owners (%s)',
  async (scenario) => {
    await withMemoryProject(async (_root, memoryPath) => {
      const pid =
        scenario === 'stalled writers'
          ? process.pid
          : Number((await exec(process.execPath, ['-p', 'process.pid'])).stdout);
      const lockDir = `${memoryPath}.locks`;
      const lockPath = `${memoryPath}.lock`;
      await mkdir(lockDir);
      const msecs = Date.now() - 1_000;
      const ids = Array.from({ length: 20 }, () => uuidv7({ msecs })).sort();
      for (const id of ids) {
        await writeFile(path.join(lockDir, `${id}.owner`), JSON.stringify({ pid, id }));
      }
      if (scenario === 'abandoned lock') {
        await fs.link(path.join(lockDir, `${ids[0]}.owner`), lockPath);
      }

      await expect(appendMemoryFile(memoryPath, testMemory)).resolves.toMatchObject({
        status: 'added'
      });
      expect(JSON.parse(await readFile(memoryPath, 'utf8'))).toEqual([testMemory]);
      await expect(readFile(lockPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      const remaining = scenario === 'abandoned lock' ? ids.slice(1) : ids;
      expect((await readdir(lockDir)).sort()).toEqual(remaining.map((id) => `${id}.owner`));
    });
  }
);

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

it('retries sharing errors when linking the memory lock', async () => {
  await withMemoryProject(async (_root, memoryPath) => {
    const link = vi.spyOn(fs, 'link');
    for (const code of sharingErrorCodes) link.mockRejectedValueOnce(sharingError(code));

    await expect(appendMemoryFile(memoryPath, testMemory)).resolves.toMatchObject({
      status: 'added'
    });
    expect(link).toHaveBeenCalledTimes(4);
  });
});

it.each(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'])(
  'explains the hard link requirement when link keeps returning %s without a lock',
  async (code) => {
    await withMemoryProject(async (_root, memoryPath) => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
      const link = vi.spyOn(fs, 'link').mockImplementation(async () => {
        if (link.mock.calls.length === 3) clock.mockReturnValue(5_001);
        throw sharingError(code);
      });

      await expect(appendMemoryFile(memoryPath, testMemory)).rejects.toThrow(
        'Use a writable filesystem that supports hard links.'
      );
      expect(link).toHaveBeenCalledTimes(code === 'EPERM' ? 3 : 1);
      expect(await readdir(`${memoryPath}.locks`)).toEqual([]);
      await expect(readFile(`${memoryPath}.lock`, 'utf8')).rejects.toMatchObject({
        code: 'ENOENT'
      });
      await expect(readFile(memoryPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });
  }
);

it('reports busy when link returns EPERM against a live lock', async () => {
  await withMemoryProject(async (_root, memoryPath) => {
    const lockPath = `${memoryPath}.lock`;
    const owner = JSON.stringify({ pid: process.pid, id: randomUUID() });
    await writeFile(lockPath, owner);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    vi.spyOn(fs, 'link').mockImplementation(async () => {
      clock.mockReturnValue(5_001);
      throw sharingError('EPERM');
    });

    await expect(appendMemoryFile(memoryPath, testMemory)).rejects.toThrow('Memory store is busy');
    expect(await readFile(lockPath, 'utf8')).toBe(owner);
  });
});

it('retries sharing errors when reading and rechecking the memory lock owner', async () => {
  await withMemoryProject(async (_root, memoryPath) => {
    const { stdout } = await exec(process.execPath, ['-p', 'process.pid']);
    const lockPath = `${memoryPath}.lock`;
    const ownerId = randomUUID();
    const owner = JSON.stringify({ pid: Number(stdout), id: ownerId });
    const reapLock = path.join(`${memoryPath}.locks`, `${ownerId}.reap`);
    await writeFile(lockPath, owner);
    const originalOpen = fs.open;
    let attempts = 0;
    const permissions = [...sharingErrorCodes, null, 'EBUSY'];
    const read = vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (file === lockPath) {
        const code = permissions[attempts++];
        if (code) throw sharingError(code);
      }
      return originalOpen(file, flags, mode);
    });
    const unlink = vi.spyOn(fs, 'unlink').mockRejectedValueOnce(sharingError('EACCES'));

    await expect(appendMemoryFile(memoryPath, testMemory)).resolves.toMatchObject({
      status: 'added'
    });
    expect(read.mock.calls.filter(([file]) => file === lockPath).length).toBeGreaterThanOrEqual(5);
    expect(unlink).toHaveBeenNthCalledWith(1, reapLock);
    expect(unlink).toHaveBeenNthCalledWith(2, reapLock);
    expect(await readdir(`${memoryPath}.locks`)).toEqual([]);
    await expect(readFile(lockPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

it('retries sharing errors when releasing the memory lock', async () => {
  await withMemoryProject(async (_root, memoryPath) => {
    const unlink = vi.spyOn(fs, 'unlink');
    for (const code of sharingErrorCodes) unlink.mockRejectedValueOnce(sharingError(code));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(appendMemoryFile(memoryPath, testMemory)).resolves.toMatchObject({
      status: 'added'
    });
    expect(unlink).toHaveBeenCalledTimes(4);
    expect(warn).not.toHaveBeenCalled();
    await expect(readFile(`${memoryPath}.lock`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

it('keeps reaping after five sharing errors while acquisition time remains', async () => {
  await withMemoryProject(async (_root, memoryPath) => {
    const { stdout } = await exec(process.execPath, ['-p', 'process.pid']);
    const lockPath = `${memoryPath}.lock`;
    await writeFile(lockPath, JSON.stringify({ pid: Number(stdout), id: randomUUID() }));
    const unlink = vi.spyOn(fs, 'unlink');
    for (let i = 0; i < 5; i++) unlink.mockRejectedValueOnce(sharingError('EPERM'));

    await expect(appendMemoryFile(memoryPath, testMemory)).resolves.toMatchObject({
      status: 'added'
    });
    expect(unlink).toHaveBeenNthCalledWith(6, lockPath);
    expect(await readdir(`${memoryPath}.locks`)).toEqual([]);
  });
});

it.each([
  ['abandoned lock', 'EPERM'],
  ['reap lock', 'EACCES'],
  ['late acquisition', 'EBUSY']
])('reports busy when unlinking the %s keeps failing with %s', async (scenario, code) => {
  await withMemoryProject(async (_root, memoryPath) => {
    const lockPath = `${memoryPath}.lock`;
    const id = randomUUID();
    const blocked =
      scenario === 'reap lock' ? path.join(`${memoryPath}.locks`, `${id}.reap`) : lockPath;
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    if (scenario === 'late acquisition') {
      const link = fs.link;
      vi.spyOn(fs, 'link').mockImplementationOnce(async (from, to) => {
        await link(from, to);
        clock.mockReturnValue(5_001);
      });
    } else {
      const { stdout } = await exec(process.execPath, ['-p', 'process.pid']);
      await writeFile(lockPath, JSON.stringify({ pid: Number(stdout), id }));
    }

    const unlink = fs.unlink;
    let attempts = 0;
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (target !== blocked) return unlink(target);
      if (++attempts === 5) clock.mockReturnValue(5_001);
      throw sharingError(code);
    });
    const save = vi.fn(async () => {});

    await expect(withMemoryWriteLock(memoryPath, save)).rejects.toThrow(
      'Memory store is busy. Retry the operation.'
    );
    expect(attempts).toBeGreaterThan(0);
    expect(save).not.toHaveBeenCalled();
  });
});

it('reports a persisted save and warns when lock release retries are exhausted', async () => {
  await withMemoryProject(async (_root, memoryPath) => {
    const unlink = vi.spyOn(fs, 'unlink').mockRejectedValue(sharingError('EPERM'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(appendMemoryFile(memoryPath, testMemory)).resolves.toEqual({
      status: 'added',
      memory: testMemory
    });
    expect(unlink).toHaveBeenCalledTimes(5);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Memory lock'));
    expect(JSON.parse(await readFile(memoryPath, 'utf8'))).toEqual([testMemory]);
    expect(JSON.parse(await readFile(`${memoryPath}.lock`, 'utf8'))).toMatchObject({
      pid: process.pid
    });
  });
});

it('recovers a failed release on the next save in the same process', async () => {
  await withMemoryProject(async (_root, memoryPath) => {
    const unlink = vi.spyOn(fs, 'unlink');
    for (let i = 0; i < 5; i++) unlink.mockRejectedValueOnce(sharingError('EPERM'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(appendMemoryFile(memoryPath, testMemory)).resolves.toMatchObject({
      status: 'added'
    });

    const next = { ...testMemory, id: 'next', memory: 'Write again without restarting' };
    await expect(appendMemoryFile(memoryPath, next)).resolves.toMatchObject({ status: 'added' });
    expect(JSON.parse(await readFile(memoryPath, 'utf8'))).toEqual([testMemory, next]);
    expect(await readdir(`${memoryPath}.locks`)).toEqual([]);
    await expect(readFile(`${memoryPath}.lock`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

it('recovers a failed release when the project directory spelling changes', async () => {
  await withMemoryProject(async (root) => {
    const project = path.join(root, 'Project');
    const alias = path.join(root, 'project');
    await mkdir(project);
    // On case-sensitive filesystems, give both spellings the same directory.
    if (!(await fs.stat(alias).catch(() => undefined))) {
      await fs.symlink(project, alias, 'junction');
    }

    const memoryPath = makePaths(project).memory;
    const retryPath = makePaths(alias).memory;
    const unlink = vi.spyOn(fs, 'unlink');
    for (let i = 0; i < 5; i++) unlink.mockRejectedValueOnce(sharingError('EPERM'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(appendMemoryFile(memoryPath, testMemory)).resolves.toMatchObject({
      status: 'added'
    });
    expect(unlink).toHaveBeenCalledTimes(5);
    expect(JSON.parse(await readFile(`${retryPath}.lock`, 'utf8'))).toMatchObject({
      pid: process.pid
    });

    const next = { ...testMemory, id: 'next', memory: 'Retry using the other spelling' };
    await expect(appendMemoryFile(retryPath, next)).resolves.toMatchObject({ status: 'added' });
    expect(JSON.parse(await readFile(memoryPath, 'utf8'))).toEqual([testMemory, next]);
    expect(await readdir(`${memoryPath}.locks`)).toEqual([]);
    await expect(readFile(`${memoryPath}.lock`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

it('preserves a replacement lock from the same PID after a failed release', async () => {
  await withMemoryProject(async (_root, memoryPath) => {
    const unlink = vi.spyOn(fs, 'unlink').mockRejectedValue(sharingError('EBUSY'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withMemoryWriteLock(memoryPath, async () => {});
    unlink.mockRestore();

    const lockPath = `${memoryPath}.lock`;
    const replacement = JSON.stringify({ pid: process.pid, id: randomUUID() });
    await writeFile(lockPath, replacement);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const link = fs.link;
    const attempts = vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (attempts.mock.calls.length === 2) clock.mockReturnValue(5_001);
      return link(from, to);
    });
    const save = vi.fn(async () => {});
    await expect(withMemoryWriteLock(memoryPath, save)).rejects.toThrow('Memory store is busy');
    expect(attempts).toHaveBeenNthCalledWith(2, expect.anything(), lockPath);
    expect(save).not.toHaveBeenCalled();
    expect(await readFile(lockPath, 'utf8')).toBe(replacement);
  });
});
