import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadProjectConfig } from '../src/server/config.js';

it.runIf(process.platform === 'win32')(
  'loads project settings for a differently cased Windows path',
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cbc-project-config-'));
    try {
      const root = path.join(dir, 'SampleRepo');
      await mkdir(root);
      const configPath = path.join(dir, 'config.json');
      await writeFile(
        configPath,
        JSON.stringify({ projects: [{ root, parsing: { maxChunks: 25000 } }] })
      );
      vi.stubEnv('CODEBASE_CONTEXT_CONFIG_PATH', configPath);

      const project = await loadProjectConfig(path.join(dir, 'samplerepo'));
      expect(project?.parsing?.maxChunks).toBe(25000);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  }
);
