import { expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makePaths } from '../src/project-state.js';
import { handle } from '../src/tools/get-team-patterns.js';
import type { ToolContext } from '../src/tools/types.js';
import { PatternDetector } from '../src/utils/usage-tracker.js';

it('keeps conflicts and ranks grounded exemplars within the selected category', async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-pattern-conflicts-'));
  const paths = makePaths(rootPath);
  const ctx: ToolContext = {
    rootPath,
    paths,
    indexState: { status: 'ready' },
    performIndexing: () => undefined
  };

  try {
    const detector = new PatternDetector();
    detector.track('stateManagement', 'React Context', { file: 'features/widget.tsx' });
    detector.track('stateManagement', 'React Context', { file: 'features/panel.tsx' });
    detector.track('stateManagement', 'React Context', {
      file: 'shared/theme.tsx',
      snippet: 'const Theme = createContext(defaultTheme);'
    });
    detector.track('stateManagement', 'redux-toolkit', { file: 'app/preferences.ts' });
    detector.track('stateManagement', 'redux-toolkit', { file: 'app/settings.ts' });
    detector.track('unitTestFramework', 'Vitest');
    detector.track('unitTestFramework', 'Jest');

    await fs.mkdir(paths.baseDir);
    const patterns = detector.getAllPatterns({
      'features/panel.tsx': ['routes/home.tsx', 'routes/help.tsx'],
      'features/widget.tsx': ['routes/home.tsx'],
      'app/settings.ts': ['routes/help.tsx']
    });
    await fs.writeFile(paths.intelligence, JSON.stringify({ patterns }));

    const all = JSON.parse((await handle({ category: 'all' }, ctx)).content![0].text);
    const state = JSON.parse((await handle({ category: 'state' }, ctx)).content![0].text);

    expect(all.conflicts.map(({ category }: { category: string }) => category)).toEqual([
      'stateManagement',
      'unitTestFramework'
    ]);
    expect(state.conflicts).toEqual([all.conflicts[0]]);
    expect(state.results).toEqual([
      { file: 'shared/theme.tsx', category: 'stateManagement', pattern: 'React Context' },
      { file: 'app/settings.ts', category: 'stateManagement', pattern: 'redux-toolkit' },
      { file: 'features/panel.tsx', category: 'stateManagement', pattern: 'React Context' }
    ]);
  } finally {
    await fs.rm(rootPath, { recursive: true, force: true });
  }
});
