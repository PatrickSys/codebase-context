import { expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makePaths } from '../src/project-state.js';
import { handle } from '../src/tools/get-style-guide.js';
import type { ToolContext } from '../src/tools/types.js';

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
