import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { getFileCommitDates } from '../src/utils/git-dates.js';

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
