import { expect, it, vi } from 'vitest';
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
