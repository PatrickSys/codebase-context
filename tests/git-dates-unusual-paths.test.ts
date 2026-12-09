import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { getFileCommitDates, parseFileCommitDates } from '../src/utils/git-dates.js';

it('keeps file names that Git prints with a backslash or a leading newline', () => {
  const newer = '2025-02-01T00:00:00Z';
  const older = '2025-01-01T00:00:00Z';
  // `git log -z` output: newest commit first, "\n" only before each commit's first path.
  const output =
    `:::${newer}\0\nfirst.ts\0\nwidget.ts\0a\\b.ts\0` +
    `:::${older}\0\nwidget.ts\0a/b.ts\0` +
    `:::${older}\0`;

  const dates = parseFileCommitDates(output);

  expect(Object.fromEntries([...dates].map(([file, date]) => [file, date.toISOString()]))).toEqual({
    'first.ts': new Date(newer).toISOString(),
    '\nwidget.ts': new Date(newer).toISOString(),
    'a\\b.ts': new Date(newer).toISOString(),
    'widget.ts': new Date(older).toISOString(),
    'a/b.ts': new Date(older).toISOString()
  });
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
