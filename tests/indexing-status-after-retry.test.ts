import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { performIndexing } from '../src/index.js';
import { createProjectState } from '../src/project-state.js';
import { handle as getStatus } from '../src/tools/get-indexing-status.js';
import type { ToolContext } from '../src/tools/types.js';

it('clears the previous indexing error after a successful retry', async () => {
  const rootPath = await mkdtemp(path.join(tmpdir(), 'cbc-status-retry-'));
  try {
    const project = createProjectState(rootPath);
    const ctx: ToolContext = {
      ...project,
      performIndexing: (incrementalOnly, _reason, skipEmbedding) =>
        performIndexing(project, incrementalOnly, skipEmbedding)
    };
    const status = async () => {
      const response = await getStatus({}, ctx);
      return JSON.parse(response.content?.[0]?.text ?? '{}');
    };
    await writeFile(path.join(rootPath, 'entry.ts'), 'export const value = 42;\n');
    await mkdir(project.paths.baseDir);
    const writerPath = path.join(project.paths.baseDir, '.writers');
    await writeFile(writerPath, 'This file blocks creation of the writer directory.');
    await ctx.performIndexing(false, undefined, true);
    expect(await status()).toMatchObject({ status: 'error', error: expect.any(String) });

    await rm(writerPath);
    await ctx.performIndexing(false, undefined, true);
    const recovered = await status();
    expect(recovered).toMatchObject({ status: 'ready', stats: { indexedFiles: 1 } });
    expect(recovered).not.toHaveProperty('error');
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
});
