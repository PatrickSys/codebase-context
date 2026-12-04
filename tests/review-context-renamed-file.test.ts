import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runReviewCli } from '../src/review-cli.js';

vi.mock('../src/tools/index.js', () => ({
  dispatchTool: async () => ({ content: [{ type: 'text', text: '{"results":[]}' }] })
}));

it('reports only edits relative to the old path when reviewing a modified rename', async () => {
  const root = mkdtempSync(join(tmpdir(), 'n6-review-rename-'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8' });
  try {
    git('init', '--quiet');
    git('config', 'user.name', 'Review Test');
    git('config', 'user.email', 'review@example.test');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.hooksPath', '.git/no-hooks');

    const common = Array.from({ length: 10 }, (_, i) => `const sharedValue${i} = ${i};\n`).join('');
    writeFileSync(join(root, '.gitignore'), '.codebase-context/\n');
    writeFileSync(join(root, 'old.js'), common + 'legacyBudget();\n');
    git('add', '.gitignore', 'old.js');
    git('commit', '--quiet', '-m', 'base');

    renameSync(join(root, 'old.js'), join(root, 'new.js'));
    writeFileSync(join(root, 'new.js'), common + 'activeBudget();\n');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'rename and edit');

    mkdirSync(join(root, '.codebase-context'));
    writeFileSync(join(root, '.codebase-context', 'index.json'), '{}');
    await runReviewCli(['--root', root, '--base', 'HEAD~1', '--no-index', '--json']);

    expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({
      summary: { filesChanged: 1, additions: 1, deletions: 1 },
      changedFiles: [
        {
          status: 'R',
          path: 'new.js',
          previousPath: 'old.js',
          additions: 1,
          deletions: 1,
          identifiers: ['activeBudget', 'legacyBudget']
        }
      ]
    });
  } finally {
    log.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
