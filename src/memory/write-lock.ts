import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { v7 as uuidv7 } from 'uuid';
import { MEMORY_LOCK_DIR_SUFFIX, MEMORY_LOCK_SUFFIX } from '../constants/codebase-context.js';

const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 25;
const NEXT_WRITER_POLL_MS = 5;
const LOCK_TURN_MS = 250;
const LOCK_BUSY = 'Memory store is busy. Retry the operation.';
const OWNER_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

type LockOwner = { pid: number; id: string };

// The writer UUID survives directory aliases. Keep the filename too, since
// a writer uses the same candidate for the memory lock and recovery guards.
const failedReleases = new Map<string, string>();

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function isTransientLockError(error: unknown): boolean {
  return isErrno(error, 'EPERM') || isErrno(error, 'EACCES') || isErrno(error, 'EBUSY');
}

function hardLinkError(cause: unknown): Error {
  return new Error(
    'Cannot create the memory lock. Use a writable filesystem that supports hard links.',
    { cause }
  );
}

async function unlinkLock(lockPath: string, deadline?: number): Promise<void> {
  for (let backoff = 10; ; backoff *= 2) {
    try {
      await fs.unlink(lockPath);
      return;
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return;
      if (!isTransientLockError(error)) throw error;
      // Always allow a short release retry, even for a link acquired too late.
      // Reaping can also use the remaining acquisition budget.
      if (backoff > 80 && (deadline === undefined || performance.now() >= deadline)) {
        throw new Error(LOCK_BUSY, { cause: error });
      }
    }
    await delay(Math.min(backoff, 80));
  }
}

function canReap(target: string, owner: LockOwner): boolean {
  if (owner.pid === process.pid) return failedReleases.get(owner.id) === path.basename(target);
  return ownerHasExited(owner.pid);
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

// UUIDv7 sorts staged owners by arrival time. Give the oldest waiter a chance
// to link before a new writer can take the lock between its polls. This is
// advisory: a stalled candidate or unreadable directory must not prevent linking.
async function waitForTurn(lockDir: string, id: string, deadline: number): Promise<void> {
  const cutoff = uuidv7({ msecs: Date.now() - LOCK_WAIT_MS });
  const entries = await fs.readdir(lockDir).catch(() => []);
  const earlier = entries
    .filter((name) => name > cutoff && name < id && name.endsWith('.owner'))
    .sort();

  // Only an advancing queue earns another turn. A pile of abandoned files
  // must not use up the acquisition deadline before the first link attempt.
  let turnUntil = Math.min(deadline, performance.now() + LOCK_TURN_MS);
  for (const [index, name] of earlier.entries()) {
    if (performance.now() >= turnUntil) return;
    const candidate = path.join(lockDir, name);
    const owner = await readLockOwner(candidate).catch(() => null);
    if (!owner || ownerHasExited(owner.pid)) continue;

    const poll = index === earlier.length - 1 ? NEXT_WRITER_POLL_MS : LOCK_POLL_MS;
    for (;;) {
      const remaining = turnUntil - performance.now();
      if (remaining <= 0) return;
      await delay(Math.min(poll, remaining));
      const present = await fs.access(candidate).then(
        () => true,
        () => false
      );
      if (!present) break;
    }
    turnUntil = Math.min(deadline, performance.now() + LOCK_TURN_MS);
  }
}

// Missing locks can be retried immediately. Unreadable or unrecognized locks stay in place.
async function readLockOwner(lockPath: string): Promise<LockOwner | null | undefined> {
  let contents: string;
  try {
    // Open without waiting on special files, and check the opened object
    // before reading so a replacement cannot race a separate path stat.
    const handle = await fs.open(lockPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return null;
      contents = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    if (isTransientLockError(error)) return null;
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
  const owner = { pid: process.pid, id: uuidv7() };
  const candidate = path.join(lockDir, `${owner.id}.owner`);
  const deadline = performance.now() + LOCK_WAIT_MS;

  async function release(target: string, retryUntil?: number): Promise<void> {
    try {
      await unlinkLock(target, retryUntil);
    } catch (error) {
      failedReleases.set(owner.id, path.basename(target));
      throw error;
    }
  }

  async function acquire(target: string): Promise<void> {
    let linkDenied: unknown;
    while (performance.now() < deadline) {
      linkDenied = undefined;
      try {
        // A hard link publishes the complete owner record exclusively. A crash
        // cannot leave an empty lock between creating it and writing the PID.
        await fs.link(candidate, target);
      } catch (error) {
        if (isErrno(error, 'ENOTSUP') || isErrno(error, 'EOPNOTSUPP') || isErrno(error, 'ENOSYS')) {
          throw hardLinkError(error);
        }
        const alreadyExists = isErrno(error, 'EEXIST');
        if (!alreadyExists && !isTransientLockError(error)) throw error;

        const previous = await readLockOwner(target);
        if (previous === undefined && alreadyExists) continue;
        // EPERM can also be a temporary sharing violation. Retry until the
        // deadline and only diagnose a denied link if the target is absent.
        if (previous === undefined && isErrno(error, 'EPERM')) linkDenied = error;
        if (previous && canReap(target, previous)) {
          // Serialize removal of this specific owner. A delayed reaper must
          // recheck the token once inside, since a writer may have replaced it.
          // If a reaper dies, its own lock can be reclaimed the same way.
          const reapLock = path.join(lockDir, `${previous.id}.reap`);
          await acquire(reapLock);
          try {
            const current = await readLockOwner(target);
            if (current?.id === previous.id && current.pid === previous.pid) {
              await unlinkLock(target, deadline);
              failedReleases.delete(previous.id);
              await fs
                .rm(path.join(lockDir, `${previous.id}.owner`), { force: true })
                .catch(() => undefined);
            }
            if (current !== null) continue;
          } finally {
            await release(reapLock, deadline);
          }
        }
        await delay(Math.min(LOCK_POLL_MS, Math.max(0, deadline - performance.now())));
        continue;
      }

      if (performance.now() < deadline) return;
      await release(target);
      break;
    }
    if (linkDenied) throw hardLinkError(linkDenied);
    throw new Error(LOCK_BUSY);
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

    await waitForTurn(lockDir, owner.id, deadline);
    await acquire(lockPath);
    try {
      return await operation();
    } finally {
      await release(lockPath).catch(() => {
        console.warn(
          'Memory lock could not be released. The next write in this process can retry cleanup.'
        );
      });
    }
  } finally {
    await fs.rm(candidate, { force: true }).catch(() => undefined);
  }
}
