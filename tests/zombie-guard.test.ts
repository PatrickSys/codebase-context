/**
 * Integration tests for zombie process prevention.
 *
 * These tests verify that the MCP server exits cleanly when no client connects
 * (handshake timeout) and that project initialization is deferred until after
 * the MCP handshake completes.
 *
 * The tests spawn real child processes to exercise the actual startup path.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  CODEBASE_CONTEXT_DIRNAME,
  KEYWORD_INDEX_FILENAME
} from '../src/constants/codebase-context.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENTRY_POINT = path.resolve(__dirname, '..', 'dist', 'index.js');

/**
 * Spawn the MCP server as a child process and wait for it to exit.
 * Returns { code, stderr, elapsed } where elapsed is in milliseconds.
 */
function spawnServer(
  args: string[],
  env: Record<string, string> = {},
  timeoutMs = 45_000
): Promise<{ code: number | null; signal: string | null; stderr: string; elapsed: number }> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let stderr = '';

    const child = spawn(process.execPath, [ENTRY_POINT, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
      timeout: timeoutMs
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({ code, signal, stderr, elapsed: Date.now() - start });
    });

    // Don't write anything to stdin — simulate the zombie scenario
    // where no MCP client sends an `initialize` message.
  });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Process ${pid} still alive after ${timeoutMs}ms`);
}

async function connectClient(
  args: string[],
  env: Record<string, string> = {}
): Promise<{ client: Client; transport: StdioClientTransport; pid: number }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY_POINT, ...args],
    env: { ...process.env, ...env }
  });
  const client = new Client({ name: 'zombie-guard-test', version: '1.0.0' });
  await client.connect(transport);

  if (transport.pid === null) {
    throw new Error('Expected stdio transport pid after initialize');
  }

  return { client, transport, pid: transport.pid };
}

interface RawMcpSession {
  child: ChildProcessWithoutNullStreams;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  request: (
    id: number,
    method: string,
    params: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
  notify: (method: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function spawnRawMcpSession(
  args: string[],
  env: Record<string, string>,
  preloadPath?: string
): RawMcpSession {
  const nodeArgs = preloadPath ? ['--import', pathToFileURL(preloadPath).href] : [];
  const child = spawn(process.execPath, [...nodeArgs, ENTRY_POINT, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env }
  });
  child.stderr.resume();
  const pending = new Map<
    string,
    {
      resolve: (message: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  let stdoutBuffer = '';

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString('utf8');
    for (;;) {
      const lineEnd = stdoutBuffer.indexOf('\n');
      if (lineEnd < 0) break;
      const line = stdoutBuffer.slice(0, lineEnd).replace(/\r$/, '');
      stdoutBuffer = stdoutBuffer.slice(lineEnd + 1);
      let message: unknown;
      try {
        message = JSON.parse(line) as unknown;
      } catch {
        continue;
      }
      if (!isRecord(message)) continue;

      if (message.method === 'roots/list' && typeof message.id === 'number') {
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { roots: [] } })}\n`
        );
        continue;
      }

      if (typeof message.id === 'number' || typeof message.id === 'string') {
        const response = pending.get(String(message.id));
        if (response) {
          clearTimeout(response.timer);
          pending.delete(String(message.id));
          response.resolve(message);
        }
      }
    }
  });
  child.on('error', (error) => {
    for (const response of pending.values()) {
      clearTimeout(response.timer);
      response.reject(error);
    }
    pending.clear();
  });
  child.once('close', () => {
    for (const response of pending.values()) {
      clearTimeout(response.timer);
      response.reject(new Error('MCP server closed before replying'));
    }
    pending.clear();
  });

  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const writeMessage = (message: Record<string, unknown>) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  return {
    child,
    closed,
    request: (id, method, params) => {
      const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(String(id));
          reject(new Error(`Timed out waiting for MCP response to ${method}`));
        }, 10_000);
        pending.set(String(id), { resolve, reject, timer });
      });
      writeMessage({ jsonrpc: '2.0', id, method, params });
      return responsePromise;
    },
    notify: (method) => writeMessage({ jsonrpc: '2.0', method })
  };
}

async function startDelayedEmbeddingEndpoint(): Promise<{
  port: number;
  requestReceived: Promise<void>;
  close: () => Promise<void>;
}> {
  let signalRequestReceived!: () => void;
  const requestReceived = new Promise<void>((resolve) => {
    signalRequestReceived = resolve;
  });
  const endpoint = createServer(() => signalRequestReceived());
  await new Promise<void>((resolve, reject) => {
    endpoint.once('error', reject);
    endpoint.listen(0, '127.0.0.1', () => {
      endpoint.off('error', reject);
      resolve();
    });
  });
  const address = endpoint.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Local embedding endpoint did not bind to a TCP port');
  }

  return {
    port: address.port,
    requestReceived,
    close: () => new Promise<void>((resolve) => endpoint.close(() => resolve()))
  };
}

function createIdleTestProjectRoot(): string {
  const rootPath = mkdtempSync(path.join(os.tmpdir(), 'codebase-context-idle-'));
  const contextDir = path.join(rootPath, CODEBASE_CONTEXT_DIRNAME);
  mkdirSync(contextDir, { recursive: true });
  writeFileSync(path.join(contextDir, KEYWORD_INDEX_FILENAME), '{}', 'utf8');
  return rootPath;
}

describe('zombie process prevention', () => {
  beforeAll(() => {
    if (!existsSync(ENTRY_POINT)) {
      throw new Error(
        `dist/index.js not found - run \`npm run build\` before the zombie-guard tests.`
      );
    }
  });

  it('exits with code 1 when no MCP client connects within timeout', async () => {
    // Use a short timeout for the test (2 seconds instead of the default 30).
    // Use os.tmpdir() as a real existing directory so path validation passes —
    // this tests the realistic scenario where a valid path IS provided but no
    // MCP client connects (which is exactly the Codex zombie scenario).
    const result = await spawnServer([os.tmpdir()], {
      CODEBASE_CONTEXT_HANDSHAKE_TIMEOUT_MS: '2000'
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('No MCP client connected within');
    expect(result.stderr).toContain('npx codebase-context --help');
    // Should exit roughly around the timeout (2s), not hang forever
    expect(result.elapsed).toBeLessThan(12_000);
  }, 15_000);

  it('exits with code 1 even when invoked with no arguments at all', async () => {
    const result = await spawnServer([], { CODEBASE_CONTEXT_HANDSHAKE_TIMEOUT_MS: '2000' });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('No MCP client connected within');
    expect(result.elapsed).toBeLessThan(12_000);
  }, 15_000);

  it('does not start indexing or file watchers before handshake', async () => {
    // With DEBUG on, the server logs "[DEBUG] Server ready" inside oninitialized.
    // Since no client ever connects, that log must never appear.
    // Use os.tmpdir() so path validation passes before the handshake timer runs.
    const result = await spawnServer([os.tmpdir()], {
      CODEBASE_CONTEXT_HANDSHAKE_TIMEOUT_MS: '2000',
      CODEBASE_CONTEXT_DEBUG: '1'
    });

    expect(result.code).toBe(1);
    // "[DEBUG] Server ready" is printed inside oninitialized — should NOT appear
    // because no client ever sends `initialize`.
    expect(result.stderr).not.toContain('[DEBUG] Server ready');
  }, 15_000);

  it('respects custom timeout via environment variable', async () => {
    const start = Date.now();
    const result = await spawnServer([], { CODEBASE_CONTEXT_HANDSHAKE_TIMEOUT_MS: '1000' });
    const elapsed = Date.now() - start;

    expect(result.code).toBe(1);
    // Should still honor a short timeout (allow CI/Windows process jitter).
    expect(elapsed).toBeGreaterThan(800);
    expect(elapsed).toBeLessThan(12_000);
  }, 15_000);

  it('exits after post-initialize idle timeout when the client stays silent', async () => {
    const rootPath = createIdleTestProjectRoot();
    const { client, pid } = await connectClient([rootPath], {
      CODEBASE_CONTEXT_STDIO_IDLE_TIMEOUT_MS: '1000'
    });

    expect(isProcessAlive(pid)).toBe(true);
    await waitForProcessExit(pid, 6000);
    await client.close().catch(() => undefined);
  }, 12_000);

  it('resets the idle timer when MCP requests keep arriving', async () => {
    const rootPath = createIdleTestProjectRoot();
    const { client, pid } = await connectClient([rootPath], {
      CODEBASE_CONTEXT_STDIO_IDLE_TIMEOUT_MS: '1500'
    });

    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(isProcessAlive(pid)).toBe(true);

    const tools = await client.listTools();
    expect(tools.tools.length).toBeGreaterThan(0);

    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(isProcessAlive(pid)).toBe(true);

    await waitForProcessExit(pid, 6000);
    await client.close().catch(() => undefined);
  }, 15_000);

  it('exits promptly after EOF while a local embedding request is pending', async () => {
    const rootPath = createIdleTestProjectRoot();
    const preloadRoot = mkdtempSync(path.join(os.tmpdir(), 'codebase-context-eof-'));
    writeFileSync(path.join(rootPath, 'pending.ts'), 'export const pending = true;\n', 'utf8');
    const endpoint = await startDelayedEmbeddingEndpoint();
    const preloadPath = path.join(preloadRoot, 'mock-fetch.mjs');
    writeFileSync(
      preloadPath,
      [
        'const nativeFetch = globalThis.fetch.bind(globalThis);',
        'globalThis.fetch = (input, init) => {',
        "  const url = new URL(typeof input === 'string' ? input : input.url);",
        "  if (url.origin === 'https://api.openai.com' && url.pathname === '/v1/embeddings') {",
        "    url.protocol = 'http:';",
        "    url.hostname = '127.0.0.1';",
        '    url.port = process.env.CODEBASE_CONTEXT_TEST_EMBEDDING_PORT;',
        '    return nativeFetch(url, init);',
        '  }',
        '  throw new Error(`Unexpected network request: ${url.origin}`);',
        '};'
      ].join('\n'),
      'utf8'
    );
    const session = spawnRawMcpSession(
      [rootPath],
      {
        CODEBASE_CONTEXT_STDIO_IDLE_TIMEOUT_MS: '0',
        EMBEDDING_PROVIDER: 'openai',
        OPENAI_API_KEY: 'test-only-no-network',
        CODEBASE_CONTEXT_TEST_EMBEDDING_PORT: String(endpoint.port)
      },
      preloadPath
    );

    try {
      await session.request(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: { roots: { listChanged: true } },
        clientInfo: { name: 'zombie-guard-test', version: '1.0.0' }
      });
      session.notify('notifications/initialized');
      await session.request(2, 'tools/call', {
        name: 'refresh_index',
        arguments: { project: rootPath, reason: 'EOF during local mock embedding' }
      });
      let endpointTimer: NodeJS.Timeout | undefined;
      const embeddingStarted = await Promise.race([
        endpoint.requestReceived.then(() => true),
        new Promise<boolean>((resolve) => {
          endpointTimer = setTimeout(() => resolve(false), 10_000);
        })
      ]);
      if (endpointTimer) clearTimeout(endpointTimer);
      expect(embeddingStarted, 'indexing must reach the local mock embedding endpoint').toBe(true);

      session.child.stdin.end();
      let exitTimer: NodeJS.Timeout | undefined;
      const exit = await Promise.race([
        session.closed,
        new Promise<null>((resolve) => {
          exitTimer = setTimeout(() => resolve(null), 3000);
        })
      ]);
      if (exitTimer) clearTimeout(exitTimer);

      expect(exit, 'stdio server must exit promptly while indexing is pending').not.toBeNull();
      expect(exit?.code).toBe(0);
      expect(exit?.signal).toBeNull();
      expect(session.child.pid).toBeDefined();
      if (session.child.pid !== undefined) {
        expect(isProcessAlive(session.child.pid)).toBe(false);
      }
    } finally {
      if (session.child.exitCode === null && session.child.signalCode === null) {
        session.child.kill('SIGKILL');
        await session.closed;
      }
      await endpoint.close();
      rmSync(rootPath, { recursive: true, force: true });
      rmSync(preloadRoot, { recursive: true, force: true });
    }
  }, 20_000);
});
