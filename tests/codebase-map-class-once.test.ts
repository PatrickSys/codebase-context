import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { GenericAnalyzer } from '../src/analyzers/generic/index.js';
import { buildCodebaseMap } from '../src/core/codebase-map.js';
import { createProjectState } from '../src/project-state.js';

it('maps a class with a method once, using the declaration as its signature', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'map-class-once-'));
  try {
    const project = createProjectState(root);
    const source = ['export class Service {', '  run() { return 1; }', '}'].join('\n');
    const { chunks } = await new GenericAnalyzer().analyze(path.join(root, 'service.ts'), source, {
      includeScopePrefix: false
    });
    for (const chunk of chunks) chunk.relativePath = 'service.ts';

    await mkdir(project.paths.baseDir);
    await writeFile(project.paths.keywordIndex, JSON.stringify({ chunks }));

    const { architecture } = await buildCodebaseMap(project);
    expect(architecture.keyInterfaces).toMatchObject([
      { name: 'Service', kind: 'class', file: 'service.ts', signatureHint: 'export class Service' }
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
