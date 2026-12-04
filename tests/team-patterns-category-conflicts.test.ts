import { expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makePaths } from '../src/project-state.js';
import { handle } from '../src/tools/get-team-patterns.js';
import type { ToolContext } from '../src/tools/types.js';
import { PatternDetector } from '../src/utils/usage-tracker.js';

it('keeps state-management conflicts when selecting the state category', async () => {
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
    for (let count = 0; count < 3; count++) detector.track('stateManagement', 'React Context');
    for (let count = 0; count < 2; count++) detector.track('stateManagement', 'redux-toolkit');
    detector.track('unitTestFramework', 'Vitest');
    detector.track('unitTestFramework', 'Jest');

    await fs.mkdir(paths.baseDir);
    await fs.writeFile(paths.intelligence, JSON.stringify({ patterns: detector.getAllPatterns() }));

    const all = JSON.parse((await handle({ category: 'all' }, ctx)).content![0].text);
    const state = JSON.parse((await handle({ category: 'state' }, ctx)).content![0].text);

    expect(all.conflicts.map(({ category }: { category: string }) => category)).toEqual([
      'stateManagement',
      'unitTestFramework'
    ]);
    expect(state.conflicts).toEqual([all.conflicts[0]]);
  } finally {
    await fs.rm(rootPath, { recursive: true, force: true });
  }
});
