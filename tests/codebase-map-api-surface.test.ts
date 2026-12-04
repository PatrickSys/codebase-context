import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { RELATIONSHIPS_FILENAME } from '../src/constants/codebase-context.js';
import { buildCodebaseMap } from '../src/core/codebase-map.js';
import { createProjectState } from '../src/project-state.js';

it('fills the API surface from export-bearing entrypoints beyond the entrypoint preview', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-map-api-'));
  try {
    const project = createProjectState(root);
    const scripts = Array.from({ length: 8 }, (_, index) => `src/task-${index}.ts`);
    const publicFile = 'src/web.ts';
    const entrypoints = [...scripts, publicFile];
    await fs.mkdir(project.paths.baseDir);
    await fs.writeFile(
      path.join(project.paths.baseDir, RELATIONSHIPS_FILENAME),
      JSON.stringify({
        graph: {
          imports: Object.fromEntries(entrypoints.map((file) => [file, ['src/shared.ts']])),
          importedBy: { 'src/shared.ts': entrypoints },
          exports: { [publicFile]: [{ name: 'serve', type: 'function' }] }
        }
      })
    );

    const { architecture } = await buildCodebaseMap(project);
    expect(architecture.entrypoints).toEqual(scripts);
    expect(architecture.apiSurface).toEqual([{ file: publicFile, exports: ['serve'] }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
