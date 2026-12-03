import { Console } from 'node:console';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { handleCliCommand } from '../src/cli.js';

it('keeps framework diagnostics off metadata JSON stdout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cbc-metadata-json-'));
  vi.stubEnv('CODEBASE_ROOT', root);
  vi.stubEnv('CODEBASE_CONTEXT_CONFIG_PATH', join(root, 'absent-config.json'));
  vi.stubEnv('CODEBASE_CONTEXT_DEBUG', undefined);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const capture = (output: string[]) =>
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        output.push(chunk.toString());
        callback();
      }
    });
  vi.stubGlobal('console', new Console({ stdout: capture(stdout), stderr: capture(stderr) }));

  try {
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'react-widget', peerDependencies: { react: '^19.0.0' } })
    );
    await handleCliCommand(['metadata', '--json']);
    expect(JSON.parse(stdout.join(''))).toMatchObject({
      status: 'success',
      metadata: { name: 'react-widget' }
    });
    expect(stderr.join('')).toContain('[selectFramework] dropped 1 claim(s)');
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
