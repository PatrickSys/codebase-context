import { expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AngularAnalyzer } from '../src/analyzers/angular/index.js';
import { ReactAnalyzer } from '../src/analyzers/react/index.js';
import { analyzerRegistry } from '../src/core/analyzer-registry.js';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { makePaths, resolveProjectPaths } from '../src/project-state.js';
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

it('omits Signals when a callback shadows a re-exported Angular signal import', async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-shadowed-signal-'));
  try {
    analyzerRegistry.register(new AngularAnalyzer());
    await fs.writeFile(
      path.join(rootPath, 'package.json'),
      JSON.stringify({ dependencies: { '@angular/core': '^19.0.0' } })
    );
    await fs.mkdir(path.join(rootPath, 'src'));
    await fs.writeFile(
      path.join(rootPath, 'src', 'jobs.service.ts'),
      `import { Injectable, signal as notify } from '@angular/core'; export { notify }; @Injectable() export class Jobs { done(notify: () => void) { notify(); } }`
    );
    await new CodebaseIndexer({ rootPath, config: { skipEmbedding: true } }).index();
    const response = await handle(
      { category: 'state' },
      {
        rootPath,
        paths: await resolveProjectPaths(rootPath),
        indexState: { status: 'ready' },
        performIndexing: () => undefined
      }
    );
    expect(JSON.parse(response.content![0].text).patterns).toEqual({});
  } finally {
    await fs.rm(rootPath, { recursive: true, force: true });
  }
});

it('reports both hook patterns in useCounter.ts without a team split', async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-hook-patterns-'));
  try {
    analyzerRegistry.register(new ReactAnalyzer());
    await fs.writeFile(
      path.join(rootPath, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { react: '^19.0.0' } })
    );
    await fs.mkdir(path.join(rootPath, 'src'));
    await fs.writeFile(
      path.join(rootPath, 'src', 'useCounter.ts'),
      `import { useState } from "react";
export function useCounter() { return useState(1); }
`
    );
    await new CodebaseIndexer({ rootPath, config: { skipEmbedding: true } }).index();
    const response = await handle(
      {},
      {
        rootPath,
        paths: await resolveProjectPaths(rootPath),
        indexState: { status: 'ready' },
        performIndexing: () => undefined
      }
    );
    const data = JSON.parse(response.content![0].text);
    const shared = { count: 1, frequency: '100%', examples: ['src/useCounter.ts'] };
    expect(data.patterns.reactHooks).toMatchObject({
      primary: { name: 'Custom hooks', ...shared },
      alsoDetected: [{ name: 'Built-in hooks', ...shared }]
    });
    expect(data.conflicts).toBeUndefined();
  } finally {
    await fs.rm(rootPath, { recursive: true, force: true });
  }
});
