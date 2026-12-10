import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPortFlag } from '../src/cli-args.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
// Run the source entry point, not dist/, so the test never exercises a stale build.
const ENTRY_POINT = path.join(REPO_ROOT, 'src', 'index.ts');
let scratchDir = '';

describe('readPortFlag', () => {
  it('returns undefined when --port is absent', () => {
    expect(readPortFlag(['node', 'index.js', '--http', '/repo'])).toBeUndefined();
  });

  it('reads both --port N and --port=N', () => {
    expect(readPortFlag(['node', 'index.js', '--http', '--port', '4000'])).toBe(4000);
    expect(readPortFlag(['node', 'index.js', '--http', '--port=4001', '/repo'])).toBe(4001);
  });

  it('uses the last --port when the flag is repeated', () => {
    expect(readPortFlag(['node', 'index.js', '--port', '4000', '--port=4001'])).toBe(4001);
    expect(readPortFlag(['node', 'index.js', '--port=4001', '--port', '4000'])).toBe(4000);
  });

  it('ignores --port when it is another option value or follows --', () => {
    expect(readPortFlag(['node', 'index.js', '--http', '--extra=--port', '41234'])).toBeUndefined();
    expect(readPortFlag(['node', 'index.js', '--http', '--', '--port=41234'])).toBeUndefined();
    expect(readPortFlag(['node', 'index.js', '--http', '--', '--port', '41234'])).toBeUndefined();
  });

  it.each([
    [['--port']],
    [['--port=']],
    [['--port', '--http']],
    [['--port=abc']],
    [['--port', '0']],
    [['--port', '65536']],
    [['--port=40.5']],
    [['--port', '-1']],
    [['--port', '4000', '--port=oops']],
    [['--port=oops', '--port', '4000']]
  ])('rejects %j instead of falling back to another port', (flags) => {
    expect(() => readPortFlag(['node', 'index.js', '--http', ...flags])).toThrow(
      /--port must be a whole number from 1 to 65535/
    );
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Start the server; stop it once it logs its listening URL, and resolve after it exits. */
function runHttpServer(
  args: string[],
  timeoutMs = 45_000
): Promise<{ code: number | null; stderr: string; listening: boolean }> {
  return new Promise((resolve, reject) => {
    let stderr = '';
    let listening = false;
    const child = spawn(process.execPath, ['--import', 'tsx', ENTRY_POINT, ...args], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        CODEBASE_CONTEXT_PORT: '',
        CODEBASE_CONTEXT_HTTP: '',
        // A missing file: the user's own server config (host, port) must not leak in.
        CODEBASE_CONTEXT_CONFIG_PATH: path.join(scratchDir, 'no-config.json')
      }
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server neither listened nor exited within ${timeoutMs}ms:\n${stderr}`));
    }, timeoutMs);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (!listening && stderr.includes('listening on http://')) {
        listening = true;
        child.kill();
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr, listening });
    });
  });
}

describe('HTTP server --port flag', () => {
  beforeAll(() => {
    scratchDir = mkdtempSync(path.join(os.tmpdir(), 'cbc-http-port-'));
  });

  afterAll(() => {
    rmSync(scratchDir, { recursive: true, force: true });
  });

  it('listens on the port given as --port=N', async () => {
    const root = path.join(scratchDir, 'project');
    mkdirSync(root);
    // Another process can take the free port before the server binds it; try a new one then.
    for (let attempt = 1; ; attempt++) {
      const port = await freePort();
      const result = await runHttpServer(['--http', `--port=${port}`, root]);
      if (!result.listening && result.stderr.includes('already in use') && attempt < 3) continue;
      expect(result.listening, result.stderr).toBe(true);
      expect(result.stderr).toContain(`:${port}/mcp`);
      break;
    }
  }, 120_000);

  it('exits with an error for an invalid --port value', async () => {
    const result = await runHttpServer(['--http', '--port=nope']);
    expect(result.listening).toBe(false);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--port must be a whole number from 1 to 65535');
  }, 60_000);
});
