import { expect, it, vi } from 'vitest';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makePaths } from '../src/project-state.js';
import { handle } from '../src/tools/get-style-guide.js';
import type { ToolContext } from '../src/tools/types.js';

it.each([{}, { query: 'naming' }])(
  'skips ignored guides before reading and honors nested negations with %j',
  async (args) => {
    const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-style-ignore-'));
    const ctx: ToolContext = {
      rootPath,
      paths: makePaths(rootPath),
      indexState: { status: 'ready' },
      performIndexing: () => undefined
    };
    const ignored = [
      path.join(rootPath, 'STYLE_GUIDE.md'),
      path.join(rootPath, 'docs/coding-style.md')
    ];
    const visible = path.join('docs', 'style-guide.md');
    const reads = vi.spyOn(fs, 'readFile');
    try {
      await fs.mkdir(path.join(rootPath, 'docs'));
      await fs.writeFile(path.join(rootPath, '.gitignore'), 'STYLE_GUIDE.md\n');
      await fs.writeFile(path.join(rootPath, 'docs/.gitignore'), '*.md\n!style-guide.md\n');
      for (const file of ignored) await fs.writeFile(file, '## Naming\nPrivate rule.\n');
      await fs.writeFile(path.join(rootPath, visible), '## Naming\nVisible rule.\n');

      const response = JSON.parse((await handle(args, ctx)).content![0].text);
      const readPaths = reads.mock.calls.map(([file]) => file);
      for (const file of ignored) expect(readPaths).not.toContain(file);
      expect(response.results).toEqual([expect.objectContaining({ file: visible })]);
    } finally {
      reads.mockRestore();
      await fs.rm(rootPath, { recursive: true, force: true });
    }
  }
);

it('reads core.ignorecase once across repeated style guide requests', async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-style-case-'));
  const ctx: ToolContext = {
    rootPath,
    paths: makePaths(rootPath),
    indexState: { status: 'ready' },
    performIndexing: () => undefined
  };
  const launched: ChildProcess[] = [];
  const record = (event: unknown) => {
    launched.push((event as { process: ChildProcess }).process);
  };
  const launches = channel('child_process');
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: rootPath });
    execFileSync('git', ['config', 'core.ignorecase', 'false'], { cwd: rootPath });
    execFileSync('git', ['config', 'extensions.worktreeConfig', 'true'], { cwd: rootPath });
    await fs.writeFile(path.join(rootPath, '.gitignore'), 'style_guide.md\n');
    await fs.writeFile(path.join(rootPath, 'STYLE_GUIDE.md'), '## Naming\nVisible rule.\n');
    launches.subscribe(record);
    for (let request = 0; request < 2; request++) {
      const response = JSON.parse((await handle({}, ctx)).content![0].text);
      expect(response.results).toEqual([expect.objectContaining({ file: 'STYLE_GUIDE.md' })]);
    }
    expect(launched.filter((child) => child.spawnargs.includes('core.ignorecase'))).toHaveLength(1);

    execFileSync('git', ['config', '--worktree', 'core.ignorecase', 'true'], { cwd: rootPath });
    const updated = JSON.parse((await handle({}, ctx)).content![0].text);
    expect(updated.status).toBe('no_results');
  } finally {
    launches.unsubscribe(record);
    await fs.rm(rootPath, { recursive: true, force: true });
  }
});

it('uses Git defaults and reloads a changed global case setting', async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-style-global-case-'));
  const configPath = path.join(rootPath, 'global-config');
  const ctx: ToolContext = {
    rootPath,
    paths: makePaths(rootPath),
    indexState: { status: 'ready' },
    performIndexing: () => undefined
  };
  vi.stubEnv('GIT_CONFIG_GLOBAL', configPath);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: rootPath });
    const repositoryConfig = path.join(rootPath, '.git', 'config');
    const config = await fs.readFile(repositoryConfig, 'utf8');
    await fs.writeFile(repositoryConfig, config.replace(/^\s*ignorecase\s*=.*$/im, ''));
    await fs.writeFile(path.join(rootPath, '.gitignore'), 'style_guide.md\n');
    await fs.writeFile(path.join(rootPath, 'STYLE_GUIDE.md'), '## Naming\nVisible rule.\n');

    const before = JSON.parse((await handle({}, ctx)).content![0].text);
    expect(before.results).toEqual([expect.objectContaining({ file: 'STYLE_GUIDE.md' })]);
    await fs.writeFile(configPath, '[core]\nignorecase = true\n');
    const after = JSON.parse((await handle({}, ctx)).content![0].text);
    expect(after.status).toBe('no_results');
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(rootPath, { recursive: true, force: true });
  }
});

it('finds a matching category beyond the unfiltered heading preview', async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-style-category-'));
  const ctx: ToolContext = {
    rootPath,
    paths: makePaths(rootPath),
    indexState: { status: 'ready' },
    performIndexing: () => undefined
  };

  try {
    await fs.writeFile(
      path.join(rootPath, 'STYLE_GUIDE.md'),
      '# Style guide\n\n## Naming\nUse clear names.\n\n## Layout\nGroup by feature.\n\n' +
        '## Testing\nUse deterministic fixtures.\n'
    );

    const preview = JSON.parse((await handle({}, ctx)).content![0].text);
    const filtered = JSON.parse((await handle({ category: 'testing' }, ctx)).content![0].text);

    expect(preview.results[0].relevantSections).toEqual(['## Naming', '## Layout']);
    expect(filtered.status).toEqual('success');
    expect(filtered.results[0].relevantSections).toEqual(['## Testing']);
  } finally {
    await fs.rm(rootPath, { recursive: true, force: true });
  }
});
