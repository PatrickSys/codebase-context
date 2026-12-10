import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { getFileCommitDates, parseFileCommitDates } from '../src/utils/git-dates.js';

const older = '2025-01-01T00:00:00Z';
const newer = '2025-02-01T00:00:00Z';
const olderEpoch = 1735689600;
const newerEpoch = 1738368000;

/**
 * Write commits with `git fast-import` instead of the worktree and the index.
 * A file name starting with `:::` is legal on a POSIX file system but Windows
 * refuses it ("Invalid path"), and `git update-index --cacheinfo` refuses it
 * too. fast-import writes the tree and commit objects directly, so `git log`
 * prints the same bytes on every platform and the case can be tested here.
 */
async function writeFastImportRepo(fixture: string): Promise<string> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'git-dates-header-'));
  const git = (args: string[]): string =>
    execFileSync(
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
      { cwd: repo, env: process.env, encoding: 'utf8' }
    );
  try {
    git(['init', '--quiet']);
    // fast-import writes refs/heads/main; point HEAD at it so a plain `git log`
    // (the command git-dates runs) sees the commits.
    git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
    execFileSync('git', ['fast-import', '--quiet'], {
      cwd: repo,
      input: fixture,
      env: process.env,
      encoding: 'utf8'
    });
    return repo;
  } catch (error) {
    // The caller only cleans up a repository it received.
    await fs.rm(repo, { recursive: true, force: true });
    throw error;
  }
}

it('keeps file names that Git prints with a backslash or a leading newline', () => {
  // `git log -z --format=%x00:::%cd --name-only` output: newest commit first,
  // an empty field from the format's leading NUL before each commit header,
  // then "\n" before each commit's first path.
  const output =
    `\0:::${newer}\0\nfirst.ts\0\nwidget.ts\0a\\b.ts\0` +
    `\0:::${older}\0\nwidget.ts\0a/b.ts\0` +
    `\0:::${older}\0`;

  const dates = parseFileCommitDates(output);

  expect(Object.fromEntries([...dates].map(([file, date]) => [file, date.toISOString()]))).toEqual({
    'first.ts': new Date(newer).toISOString(),
    '\nwidget.ts': new Date(newer).toISOString(),
    'a\\b.ts': new Date(newer).toISOString(),
    'widget.ts': new Date(older).toISOString(),
    'a/b.ts': new Date(older).toISOString()
  });
});

it('reads a path that starts with ::: as a path, not as a commit header', () => {
  // Captured bytes from a real `git log -z --relative --format=%x00:::%cd
  // --name-only --date=iso-strict` over two commits: the newer one touches only
  // 000.ts, the older one adds 000.ts, :::marker.ts and ZZZ.ts.
  const output =
    '\0:::2025-02-01T00:00:00Z\0\n000.ts\0' +
    '\0:::2025-01-01T00:00:00Z\0\n000.ts\0:::marker.ts\0ZZZ.ts\0';

  const dates = parseFileCommitDates(output);

  expect(Object.fromEntries([...dates].map(([file, date]) => [file, date.toISOString()]))).toEqual({
    '000.ts': new Date(newer).toISOString(),
    ':::marker.ts': new Date(older).toISOString(),
    'ZZZ.ts': new Date(older).toISOString()
  });
});

it('reads a first path that looks exactly like a commit header as a path', () => {
  // Captured bytes from a real `git log` over a commit whose first path is
  // literally a headered date and whose second path starts with `:::`.
  const output =
    '\0:::2025-02-01T00:00:00Z\0\nZZZ.ts\0' +
    '\0:::2025-01-01T00:00:00Z\0\n:::2025-01-01T00:00:00Z\0:::marker.ts\0ZZZ.ts\0';

  const dates = parseFileCommitDates(output);

  expect(Object.fromEntries([...dates].map(([file, date]) => [file, date.toISOString()]))).toEqual({
    'ZZZ.ts': new Date(newer).toISOString(),
    ':::2025-01-01T00:00:00Z': new Date(older).toISOString(),
    ':::marker.ts': new Date(older).toISOString()
  });
});

it('keys a commit date for a file named :::marker.ts and the files after it', async () => {
  const repo = await writeFastImportRepo(
    [
      'commit refs/heads/main',
      `committer CBC test <cbc-test@example.test> ${olderEpoch} +0000`,
      'data 5',
      'first',
      'M 100644 inline 000.ts',
      'data 3',
      'a=1',
      'M 100644 inline :::marker.ts',
      'data 3',
      'm=1',
      'M 100644 inline ZZZ.ts',
      'data 3',
      'z=1',
      '',
      'commit refs/heads/main',
      `committer CBC test <cbc-test@example.test> ${newerEpoch} +0000`,
      'data 6',
      'second',
      'M 100644 inline 000.ts',
      'data 3',
      'a=2',
      ''
    ].join('\n')
  );
  try {
    const dates = await getFileCommitDates(repo);

    expect([...dates.keys()].sort()).toEqual(['000.ts', ':::marker.ts', 'ZZZ.ts']);
    for (const [file, date] of dates) {
      expect(Number.isNaN(date.getTime()), file).toBe(false);
    }
    expect(dates.get('000.ts')).toEqual(new Date(newer));
    expect(dates.get(':::marker.ts')).toEqual(new Date(older));
    expect(dates.get('ZZZ.ts')).toEqual(new Date(older));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

it('keys Git dates by the real path when a file name has non-ASCII characters', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'git-dates-unusual-paths-'));
  try {
    const files = ['café.ts', 'src/日本語.ts', 'src/plain name.ts'];
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), 'export const value = 1;\n');
    }

    execFileSync('git', ['init', '--quiet'], { cwd: repo });
    // Git's default: quote "unusual" path names in its output. Set it here so a
    // developer's global core.quotePath=false cannot hide the behaviour.
    execFileSync('git', ['config', 'core.quotePath', 'true'], { cwd: repo });
    execFileSync('git', ['add', '-f', '--', ...files], { cwd: repo });
    const date = '2025-01-02T03:04:05Z';
    execFileSync(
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
        'commit',
        '--quiet',
        '-m',
        'Add files'
      ],
      { cwd: repo, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }
    );

    const dates = await getFileCommitDates(repo);
    for (const file of files) {
      expect(dates.get(file), file).toEqual(new Date(date));
    }
    expect([...dates.keys()].sort()).toEqual([...files].sort());
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
