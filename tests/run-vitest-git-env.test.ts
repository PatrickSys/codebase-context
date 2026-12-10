import { execFileSync, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const runVitest = path.join(repoRoot, 'scripts', 'run-vitest.mjs');
const envWithoutGit = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_'))
);

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=CBC test',
      '-c',
      'user.email=cbc-test@example.test',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=.git/no-hooks',
      ...args
    ],
    { cwd, env: envWithoutGit, encoding: 'utf8' }
  ).trim();
}

it('keeps git commands run by tests out of the repository whose hook runs the suite', async () => {
  const host = await fs.mkdtemp(path.join(os.tmpdir(), 'run-vitest-host-'));
  try {
    await fs.writeFile(path.join(host, 'README.md'), 'host\n');
    git(host, ['init', '--quiet']);
    git(host, ['add', 'README.md']);
    git(host, ['commit', '--quiet', '-m', 'host']);
    const headBefore = git(host, ['rev-parse', 'HEAD']);

    // A pre-push hook in a linked worktree exports an absolute GIT_DIR, and the
    // hook runs the suite through this script. git-dates-subfolder.test.ts runs
    // `git init`, `git add` and `git commit` in a temporary directory.
    const result = spawnSync(process.execPath, [runVitest, 'tests/git-dates-subfolder.test.ts'], {
      cwd: repoRoot,
      env: { ...envWithoutGit, GIT_DIR: path.join(host, '.git') },
      encoding: 'utf8',
      timeout: 120_000
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(git(host, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(git(host, ['status', '--porcelain'])).toBe('');
  } finally {
    await fs.rm(host, { recursive: true, force: true });
  }
}, 180_000);

it('lets tests commit when the suite runs inside a receive hook quarantine', async () => {
  // Server-side hooks (pre-receive, update) run with GIT_QUARANTINE_PATH set, and Git
  // then refuses every ref update: a test's own `git commit` in a temp repository
  // fails with "ref updates forbidden inside quarantine environment".
  const quarantine = await fs.mkdtemp(path.join(os.tmpdir(), 'run-vitest-quarantine-'));
  try {
    const result = spawnSync(process.execPath, [runVitest, 'tests/git-dates-subfolder.test.ts'], {
      cwd: repoRoot,
      env: { ...envWithoutGit, GIT_QUARANTINE_PATH: quarantine },
      encoding: 'utf8',
      timeout: 120_000
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  } finally {
    await fs.rm(quarantine, { recursive: true, force: true });
  }
}, 180_000);
