import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { getFileCommitDates } from '../src/utils/git-dates.js';

it('keys Git dates relative to the project being indexed inside a repository', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'git-dates-subfolder-'));
  try {
    const project = path.join(repo, 'packages', 'web');
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'widget.ts'), 'export const widget = 1;\n');

    execFileSync('git', ['init', '--quiet'], { cwd: repo });
    execFileSync('git', ['add', '-f', '--', 'packages/web/widget.ts'], { cwd: repo });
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
        'Add widget'
      ],
      { cwd: repo, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }
    );

    const dates = await getFileCommitDates(project);
    expect(dates.get('widget.ts')).toEqual(new Date(date));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
