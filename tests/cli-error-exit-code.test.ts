import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const entrypoint = resolve(import.meta.dirname, '../src/index.ts');

it.each([false, true])(
  'exits unsuccessfully when cycles has no index (json=%s)',
  async (json) => {
    const root = await mkdtemp(join(tmpdir(), 'cbc-cycles-exit-'));
    try {
      const result = spawnSync(
        process.execPath,
        ['--import', import.meta.resolve('tsx'), entrypoint, 'cycles', ...(json ? ['--json'] : [])],
        {
          cwd: root,
          env: { ...process.env, CODEBASE_ROOT: root },
          encoding: 'utf8',
          timeout: 15_000
        }
      );
      expect(result.error).toBeUndefined();
      const message = 'Failed to detect circular dependencies. Run indexing first.';
      if (json) {
        expect(result.stdout, 'cycles --json should write JSON to stdout').not.toBe('');
        expect(JSON.parse(result.stdout)).toMatchObject({ status: 'error', message });
      } else {
        expect(result.stderr).toContain(`Error: ${message}`);
      }
      expect(result.status).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000
);
