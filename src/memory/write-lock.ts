import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MEMORY_LOCK_DIR_SUFFIX, MEMORY_LOCK_SUFFIX } from '../constants/codebase-context.js';

const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 25;
const OWNER_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

type LockOwner = { pid: number; id: string };

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function ownerHasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Permission errors cannot establish that the owner exited.
    return isErrno(error, 'ESRCH');
  }
}

// Missing locks can be retried immediately. Unrecognized locks stay in place.
async function readLockOwner(lockPath: string): Promise<LockOwner | null | undefined> {
  let contents: string;
  try {
    contents = await fs.readFile(lockPath, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }

  let owner: unknown;
  try {
    owner = JSON.parse(contents);
  } catch {
    return null;
  }
  if (
    typeof owner !== 'object' ||
    owner === null ||
    !('pid' in owner) ||
    typeof owner.pid !== 'number' ||
    !Number.isInteger(owner.pid) ||
    owner.pid < 1 ||
    owner.pid > 0x7fffffff ||
    !('id' in owner) ||
    typeof owner.id !== 'string' ||
    !OWNER_ID.test(owner.id)
  ) {
    return null;
  }
  return { pid: owner.pid, id: owner.id };
}

export async function withMemoryWriteLock<T>(
  memoryPath: string,
  operation: () => Promise<T>
): Promise<T> {
  const lockPath = `${memoryPath}${MEMORY_LOCK_SUFFIX}`;
  const lockDir = `${memoryPath}${MEMORY_LOCK_DIR_SUFFIX}`;
  const owner = { pid: process.pid, id: randomUUID() };
  const candidate = path.join(lockDir, `${owner.id}.owner`);
  const deadline = performance.now() + LOCK_WAIT_MS;

  async function acquire(target: string): Promise<void> {
    while (performance.now() < deadline) {
      try {
        // A hard link publishes the complete owner record exclusively. A crash
        // cannot leave an empty lock between creating it and writing the PID.
        await fs.link(candidate, target);
        if (performance.now() < deadline) return;
        await fs.unlink(target);
        break;
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) throw error;
      }

      const previous = await readLockOwner(target);
      if (previous === undefined) continue;
      if (previous && ownerHasExited(previous.pid)) {
        // Serialize removal of this specific owner. A delayed reaper must
        // recheck the token once inside, since a writer may have replaced it.
        // If a reaper dies, its own lock can be reclaimed the same way.
        const reapLock = path.join(lockDir, `${previous.id}.reap`);
        await acquire(reapLock);
        try {
          if ((await readLockOwner(target))?.id === previous.id) {
            await fs.unlink(target);
            await fs
              .rm(path.join(lockDir, `${previous.id}.owner`), { force: true })
              .catch(() => undefined);
          }
        } finally {
          await fs.unlink(reapLock);
        }
        continue;
      }
      await delay(Math.min(LOCK_POLL_MS, Math.max(0, deadline - performance.now())));
    }
    throw new Error('Memory store is busy. Retry the operation.');
  }

  await fs.mkdir(path.dirname(memoryPath), { recursive: true });
  await fs.mkdir(lockDir, { recursive: true, mode: 0o700 });
  const stagedOwner = await fs.open(candidate, 'wx', 0o600);
  try {
    try {
      await stagedOwner.writeFile(JSON.stringify(owner), 'utf8');
    } finally {
      await stagedOwner.close();
    }

    await acquire(lockPath);
    try {
      return await operation();
    } finally {
      await fs.unlink(lockPath);
    }
  } finally {
    await fs.rm(candidate, { force: true }).catch(() => undefined);
  }
}
