import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { IndexSignalSchema } from '../src/core/index-signal.js';
import { afterEach, expect, it } from 'vitest';
import { CodebaseIndexer, type IndexerOptions } from '../src/core/indexer.js';
import { resolveIndexArtifact } from '../src/core/index-generation.js';
import { readIndexMeta, type IndexMeta } from '../src/core/index-meta.js';
import { readManifest } from '../src/core/manifest.js';
import { makePaths } from '../src/project-state.js';
import type { ProjectConfig } from '../src/server/config.js';
import { handle as searchTool } from '../src/tools/search-codebase.js';
import type { IntelligenceData } from '../src/types/index.js';
import type { ToolContext } from '../src/tools/types.js';

let root = '';
const clients: Array<{ client: Client; transport: StdioClientTransport }> = [];
const children: ChildProcess[] = [];
const nativeSessions = new Map<Client, { root: string; stderr: () => string }>();
afterEach(async () => {
  for (const item of clients.splice(0)) {
    await item.client.close().catch(() => {});
    await item.transport.close().catch(() => {});
  }
  nativeSessions.clear();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGKILL');
    await exited;
  }
  if (root) await fs.rm(root, { recursive: true, force: true });
  root = '';
});
async function fixture(
  file = 'route.ts',
  source = 'export function route() { return "original"; }',
  config: IndexerOptions['config'] = {}
) {
  await createProject({ [file]: source });
  await new CodebaseIndexer({ rootPath: root, config: { skipEmbedding: true, ...config } }).index();
}
async function createProject(files: Record<string, string>) {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-late-recovery-'));
  for (const [file, source] of Object.entries(files)) {
    await fs.writeFile(path.join(root, file), source);
  }
}
async function editStoredMeta(edit: (meta: IndexMeta) => void) {
  const directory = path.dirname(await resolveIndexArtifact(root, 'index.json'));
  for (const metaPath of [
    path.join(root, '.codebase-context', 'index-meta.json'),
    path.join(directory, 'index-meta.json')
  ]) {
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as IndexMeta;
    edit(meta);
    await fs.writeFile(metaPath, JSON.stringify(meta));
  }
}
async function corruptLocation() {
  const indexPath = await resolveIndexArtifact(root, 'index.json');
  const value = JSON.parse(await fs.readFile(indexPath, 'utf8'));
  value.chunks[0].filePath = path.join(root, '..', 'foreign.ts');
  await fs.writeFile(indexPath, JSON.stringify(value));
}
const NativePayloadSchema = z
  .object({
    status: z.string(),
    index: IndexSignalSchema.optional(),
    project: z.object({ indexStatus: z.string() }).passthrough(),
    results: z.array(z.object({ file: z.string() }).passthrough()).optional(),
    error: z.string().optional(),
    message: z.string().optional()
  })
  .passthrough();
function decode(response: unknown): z.infer<typeof NativePayloadSchema> {
  const envelope = z
    .object({
      content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough())
    })
    .parse(response);
  const item = envelope.content.find((item) => item.type === 'text');
  if (!item?.text) throw Error('Expected JSON text');
  return NativePayloadSchema.parse(JSON.parse(item.text));
}

async function configure(projectConfig?: Omit<ProjectConfig, 'root'>) {
  const home = path.join(root, '.profile');
  await fs.mkdir(home, { recursive: true });
  const config = path.join(home, 'server.json');
  await fs.writeFile(
    config,
    JSON.stringify(projectConfig ? { projects: [{ root, ...projectConfig }] } : {})
  );
  return { home, config };
}

const entrypoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));

async function server(projectConfig?: Omit<ProjectConfig, 'root'>) {
  const { home, config } = await configure(projectConfig);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', import.meta.resolve('tsx'), entrypoint, root],
    cwd: root,
    env: {
      ...process.env,
      CODEBASE_CONTEXT_CONFIG_PATH: config,
      CODEBASE_CONTEXT_DEBOUNCE_MS: '60000',
      HOME: home,
      USERPROFILE: home,
      HF_HOME: path.join(home, 'models')
    },
    stderr: 'pipe'
  });
  let stderr = '';
  transport.stderr?.on('data', (data) => {
    stderr += data.toString();
  });
  const client = new Client({ name: 'late-index-state-regression', version: '1.0.0' });
  nativeSessions.set(client, { root, stderr: () => stderr });
  clients.push({ client, transport });
  try {
    await client.connect(transport);
  } catch (error) {
    throw new Error(`SDK connection failed: ${stderr}`, { cause: error });
  }
  return { client, stderr: () => stderr };
}
async function captureEnvelope<T>(client: Client, phase: string, response: T): Promise<T> {
  const session = nativeSessions.get(client);
  const envelope = {
    phase,
    time: new Date().toISOString(),
    root: session?.root,
    response,
    serverStderr: session?.stderr()
  };
  const diagnosticPath = process.env.CBC_TEST_SDK_DIAGNOSTICS;
  if (diagnosticPath) await fs.appendFile(diagnosticPath, JSON.stringify(envelope) + '\n');
  return response;
}
async function status(client: Client, expected: string, phase = 'status') {
  const deadline = Date.now() + 20000;
  for (;;) {
    const response = await captureEnvelope(
      client,
      phase,
      await client.callTool({ name: 'get_indexing_status', arguments: {} })
    );
    let result: ReturnType<typeof decode>;
    try {
      result = decode(response);
    } catch (error) {
      const session = nativeSessions.get(client);
      throw new Error(
        `Native status decoding failed before ${expected}: ${JSON.stringify({ phase, response, serverStderr: session?.stderr() })}`,
        { cause: error }
      );
    }
    if (result.status === expected) return result;
    if (Date.now() >= deadline) throw Error(`Did not reach ${expected}: ${JSON.stringify(result)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
async function holdWriter() {
  const child = fork(
    fileURLToPath(new URL('./helpers/index-writer-child.ts', import.meta.url)),
    [root, 'hold', 'full'],
    { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }
  );
  children.push(child);
  let stderr = '';
  child.stderr?.on('data', (data) => {
    stderr += data.toString();
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`Writer did not stage: ${stderr}`)), 20000);
    child.on('message', (message) => {
      if (typeof message === 'object' && message !== null && 'type' in message) {
        if (message.type === 'staged') {
          clearTimeout(timer);
          resolve();
        } else if (message.type === 'failed') {
          clearTimeout(timer);
          reject(Error(JSON.stringify(message)));
        }
      }
    });
    child.once('error', reject);
  });
  return child;
}

async function killWriter(child: ChildProcess) {
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGKILL');
  await exited;
}

it('indexes addedAfterHandshake.ts before serving the first SDK search', async () => {
  await fixture();
  const oldBuild = (await readIndexMeta(root)).buildId;
  const { client } = await server();
  const writer = await holdWriter();
  await fs.writeFile(
    path.join(root, 'addedAfterHandshake.ts'),
    'export function renewalReconciliationJob() { return 2; }'
  );

  const search = async () =>
    decode(
      await client.callTool({
        name: 'search_codebase',
        arguments: { query: 'renewalReconciliationJob' }
      })
    );
  expect(await search()).toMatchObject({
    status: 'indexing',
    project: { indexStatus: 'indexing' }
  });
  expect((await readIndexMeta(root)).buildId).toBe(oldBuild);
  await killWriter(writer);

  await status(client, 'ready');
  expect(await search()).toMatchObject({
    status: 'success',
    index: { status: 'ready', confidence: 'high', action: 'served' },
    results: [
      expect.objectContaining({
        file: expect.stringMatching(/(?:^|[/\\])addedAfterHandshake\.ts:/)
      })
    ]
  });
  expect((await readIndexMeta(root)).buildId).not.toBe(oldBuild);
}, 30000);

it('withholds the FastAPI example when .gitignore excludes /routes.py after the SDK handshake', async () => {
  const snippet = 'db = Depends(get_db)';
  await fixture('routes.py', `from fastapi import Depends\n\n${snippet}\n`);
  const oldBuild = (await readIndexMeta(root)).buildId;
  const intelligence = await resolveIndexArtifact(root, 'intelligence.json');
  expect(await fs.readFile(intelligence, 'utf8')).toContain(snippet);

  const { client } = await server();
  const writer = await holdWriter();
  await fs.writeFile(path.join(root, '.gitignore'), '/routes.py\n');

  const patterns = () =>
    client.callTool({ name: 'get_team_patterns', arguments: { category: 'di' } });
  const first = await patterns();
  expect(JSON.stringify(first)).not.toContain(snippet);
  expect(decode(first)).toMatchObject({ status: 'indexing', project: { indexStatus: 'indexing' } });
  expect((await readIndexMeta(root)).buildId).toBe(oldBuild);
  await killWriter(writer);

  await status(client, 'ready');
  const refreshed = await patterns();
  expect(decode(refreshed)).toMatchObject({
    status: 'success',
    index: { status: 'ready', confidence: 'high', action: 'served' }
  });
  expect(JSON.stringify(refreshed)).not.toContain('routes.py');
  expect((await readIndexMeta(root)).buildId).not.toBe(oldBuild);
}, 30000);

it('indexes addedWhileClosed.ts before a restarted SDK session reports ready', async () => {
  await fixture('before.ts', 'export function before() { return 1; }');
  const first = await server();
  await status(first.client, 'ready');
  await first.client.close();

  await fs.writeFile(
    path.join(root, 'addedWhileClosed.ts'),
    'export function renewalReconciliationJob() { return 2; }'
  );

  const restarted = await server();
  await status(restarted.client, 'ready');
  const result = decode(
    await restarted.client.callTool({
      name: 'search_codebase',
      arguments: { query: 'renewalReconciliationJob' }
    })
  );
  expect(result.index).toMatchObject({ status: 'ready', confidence: 'high', action: 'served' });
  expect(result.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ file: expect.stringMatching(/(?:^|[/\\])addedWhileClosed\.ts:/) })
    ])
  );
}, 30000);

it.skipIf(process.platform === 'win32')(
  'reports ready after restarting with a source-named FIFO and leaves it out of the index',
  async () => {
    await fixture();
    const first = await server();
    await status(first.client, 'ready');
    await first.client.close();

    execFileSync('mkfifo', [path.join(root, 'dormant.ts')]);

    const restarted = await server();
    const response = await restarted.client.callTool(
      { name: 'get_indexing_status', arguments: {} },
      undefined,
      { timeout: 15000 }
    );
    expect(decode(response)).toMatchObject({ status: 'ready', project: { indexStatus: 'ready' } });
    const manifest = await readManifest(await resolveIndexArtifact(root, 'manifest.json'));
    expect(manifest?.files).toEqual({ 'route.ts': expect.any(String) });
  },
  30000
);

it('withholds localOnly.ts when .gitignore changes while the SDK session is closed', async () => {
  const source = 'export function deliberatelyLocalNote() { return 2; }';
  await fixture('localOnly.ts', source);
  const query = (client: Client) =>
    client.callTool({
      name: 'search_codebase',
      arguments: { query: 'deliberatelyLocalNote', mode: 'full', includeSnippets: true }
    });
  const first = await server();
  await status(first.client, 'ready');
  expect(JSON.stringify(await query(first.client))).toContain(source);
  await first.client.close();

  const held = await holdWriter();
  await fs.writeFile(path.join(root, '.gitignore'), '/localOnly.ts\n');
  const restarted = await server();
  const during = await query(restarted.client);
  const context = await restarted.client.readResource({ uri: 'codebase://context' });
  await killWriter(held);
  await status(restarted.client, 'ready');
  const after = await query(restarted.client);

  expect(JSON.stringify(after)).not.toContain(source);
  expect(decode(after).results).toEqual([]);
  expect(decode(during)).toMatchObject({ status: 'indexing' });
  expect(JSON.stringify(during)).not.toContain(source);
  expect(JSON.stringify(context)).toContain('Checking the stored index against current sources.');
  expect(JSON.stringify(context)).not.toContain('localOnly.ts');
}, 30000);

it('uses actual late-corruption state through the SDK and does not duplicate an already-running rebuild', async () => {
  await fixture();
  const s = await server();
  await status(s.client, 'ready', 'initial ready');
  await corruptLocation();
  const held = await holdWriter();
  const query = () =>
    s.client.callTool(
      { name: 'search_codebase', arguments: { query: 'route', limit: 5 } },
      undefined,
      { timeout: 20000 }
    );
  const first = decode(await captureEnvelope(s.client, 'first corrupt search', await query()));
  expect(first.status).toBe('indexing');
  expect(first.index).toMatchObject({
    status: 'indexing',
    confidence: 'low',
    action: 'rebuild-started'
  });
  expect(first.project.indexStatus).toBe('indexing');
  const starts = s.stderr().match(/Indexing \(full\)/g)?.length ?? 0;
  const second = decode(
    await captureEnvelope(s.client, 'second search while held writer', await query())
  );
  expect(second.status).toBe('indexing');
  expect(second.index?.status).toBe('indexing');
  expect(second.project.indexStatus).toBe('indexing');
  expect(s.stderr().match(/Indexing \(full\)/g)?.length ?? 0).toBe(starts);
  const exited = new Promise<void>((resolve) => held.once('exit', () => resolve()));
  held.kill('SIGKILL');
  await exited;
  await status(s.client, 'ready', 'after killed held writer');
  const healthy = decode(
    await captureEnvelope(s.client, 'healthy search after recovery', await query())
  );
  expect(healthy.status).toBe('success');
  expect(healthy.index).toMatchObject({ status: 'ready', action: 'served' });
  expect(healthy.project.indexStatus).toBe('ready');
}, 30000);
it('auto-heals a forged stored body through the real SDK without exposing its header', async () => {
  await fixture();
  const s = await server();
  await status(s.client, 'ready');
  const file = await resolveIndexArtifact(root, 'index.json');
  const value = z
    .object({ chunks: z.array(z.object({ content: z.string() }).passthrough()) })
    .passthrough()
    .parse(JSON.parse(await fs.readFile(file, 'utf8')));
  for (const chunk of value.chunks)
    chunk.content = '// FORGED_HEADER_MUST_NOT_ESCAPE\n' + chunk.content;
  await fs.writeFile(file, JSON.stringify(value));
  const query = () =>
    s.client.callTool(
      { name: 'search_codebase', arguments: { query: 'route', limit: 5 } },
      undefined,
      { timeout: 20000 }
    );
  const first = await query();
  expect(JSON.stringify(first)).not.toContain('FORGED_HEADER_MUST_NOT_ESCAPE');
  expect(decode(first).index?.action).not.toBe('served');
  await status(s.client, 'ready');
  const healthy = await query();
  expect(decode(healthy).status).toBe('success');
  expect(decode(healthy).index).toMatchObject({ status: 'ready', action: 'served' });
  expect(JSON.stringify(healthy)).not.toContain('FORGED_HEADER_MUST_NOT_ESCAPE');
}, 30000);
it('reports failed capacity recovery through the real SDK without changing the old pointer/vector marker', async () => {
  await fixture();
  await new CodebaseIndexer({ rootPath: root, config: { skipEmbedding: true } }).index();
  await new CodebaseIndexer({ rootPath: root, config: { skipEmbedding: true } }).index();
  const directory = path.join(root, '.codebase-context', '.generations');
  const pointer = path.join(root, '.codebase-context', 'index-meta.json');
  const meta = JSON.parse(await fs.readFile(pointer, 'utf8'));
  const pins = path.join(root, '.codebase-context', '.pins');
  await fs.mkdir(pins, { recursive: true });
  for (const id of (await fs.readdir(directory)).filter((id) => id !== meta.buildId))
    await fs.writeFile(
      path.join(pins, `${id}.json`),
      JSON.stringify({ pid: process.pid, buildId: id })
    );
  const s = await server();
  await status(s.client, 'ready');
  await corruptLocation();
  const before = await fs.readFile(pointer);
  const marker = path.join(directory, meta.buildId, 'index', 'index-build.json');
  const markerBytes = await fs.readFile(marker);
  const response = decode(
    await s.client.callTool(
      { name: 'search_codebase', arguments: { query: 'route', limit: 5 } },
      undefined,
      { timeout: 20000 }
    )
  );
  expect(response.index?.status).toBe(response.status);
  expect(response.index?.confidence).toBe('low');
  expect(response.index?.action).not.toBe('served');
  const failed = await status(s.client, 'error');
  expect(failed.project.indexStatus).toBe('error');
  expect(failed.error ?? failed.message).toMatch(/capacity|deferred/i);
  expect(await fs.readFile(pointer)).toEqual(before);
  expect(await fs.readFile(marker)).toEqual(markerBytes);
}, 30000);
it('reuses an unchanged index at startup and abstains when a source changes after readiness', async () => {
  await fixture();
  const pointer = path.join(root, '.codebase-context', 'index-meta.json');
  const before = await fs.readFile(pointer);
  const s = await server();
  await status(s.client, 'ready');
  expect(await fs.readFile(pointer)).toEqual(before);
  await fs.writeFile(
    path.join(root, 'route.ts'),
    'export function renamed() { return "changed after startup"; }'
  );
  const result = decode(
    await s.client.callTool(
      { name: 'search_codebase', arguments: { query: 'route', limit: 5 } },
      undefined,
      { timeout: 20000 }
    )
  );
  expect(result.status).toBe('no_fresh_results');
  expect(result.index).toMatchObject({ status: 'ready', action: 'served' });
  expect(result.project.indexStatus).toBe('ready');
  expect(await fs.readFile(pointer)).toEqual(before);
}, 30000);

it('serves the first search of a matching generation during a held writer', async () => {
  await fixture();
  const pointer = path.join(root, '.codebase-context', 'index-meta.json');
  const before = await fs.readFile(pointer);
  const writer = await holdWriter();

  const restarted = await server();
  const result = decode(
    await restarted.client.callTool({ name: 'search_codebase', arguments: { query: 'route' } })
  );

  expect(result).toMatchObject({
    status: 'success',
    index: { status: 'ready', confidence: 'high', action: 'served' },
    project: { indexStatus: 'ready' },
    results: [expect.objectContaining({ file: expect.stringMatching(/(?:^|[/\\])route\.ts:/) })]
  });
  expect(writer.exitCode).toBeNull();
  expect(writer.signalCode).toBeNull();
  expect(await fs.readFile(pointer)).toEqual(before);
  expect(restarted.stderr()).not.toMatch(/Indexing \((?:full|incremental)\):/);
}, 30000);

it('rebuilds once before serving a pre-inputs two-file index after maxChunks increases', async () => {
  await createProject({
    'first.ts': 'export const uniqueApples = 1;',
    'second.ts': 'export const uniqueCherries = 2;'
  });
  await new CodebaseIndexer({
    rootPath: root,
    config: { skipEmbedding: true, parsing: { maxChunks: 1 } }
  }).index();
  const oldBuild = await readIndexMeta(root);
  const indexFile = await resolveIndexArtifact(root, 'index.json');
  const { chunks } = JSON.parse(await fs.readFile(indexFile, 'utf8')) as {
    chunks: { content: string }[];
  };
  expect(chunks).toHaveLength(1);
  const omittedSymbol = chunks[0].content.includes('uniqueApples')
    ? 'uniqueCherries'
    : 'uniqueApples';
  await editStoredMeta((meta) => delete meta.indexingInputs);

  const projectConfig = { parsing: { maxChunks: 2 } };
  const writer = await holdWriter();
  const first = await server(projectConfig);
  const search = async (client: Client, query: string) =>
    decode(await client.callTool({ name: 'search_codebase', arguments: { query } }));
  const pending = await search(first.client, omittedSymbol);
  expect(pending).toMatchObject({
    status: 'indexing',
    project: { indexStatus: 'indexing' }
  });
  expect(pending.results).toBeUndefined();
  expect((await readIndexMeta(root)).buildId).toBe(oldBuild.buildId);
  const exited = new Promise<void>((resolve) => writer.once('exit', () => resolve()));
  writer.kill('SIGKILL');
  await exited;
  await status(first.client, 'ready');
  const migrated = await readIndexMeta(root);
  expect(migrated.buildId).not.toBe(oldBuild.buildId);
  expect(migrated.indexingInputs).toMatchObject({ maxChunks: 2 });
  await first.client.close();

  const restarted = await server(projectConfig);
  for (const [query, file] of [
    ['uniqueApples', /(?:^|[/\\])first\.ts:/],
    ['uniqueCherries', /(?:^|[/\\])second\.ts:/]
  ] as const) {
    expect(await search(restarted.client, query)).toMatchObject({
      status: 'success',
      index: { status: 'ready', confidence: 'high', action: 'served' },
      results: [expect.objectContaining({ file: expect.stringMatching(file) })]
    });
  }
  expect(await readIndexMeta(root)).toEqual(migrated);
  expect(restarted.stderr()).not.toMatch(/Indexing \((?:full|incremental)\):/);
}, 30000);

it('replaces a persisted pre-#235 8 MiB FastAPI example on startup', async () => {
  const maxFileSize = 8 * 1024 * 1024;
  const prefix = 'if ready: from fastapi import Depends; before = "';
  const match = '"; db = Depends(get_db); after = "';
  const source = `${prefix}${'a'.repeat(maxFileSize / 2)}${match}${'b'.repeat(
    maxFileSize / 2 - prefix.length - match.length - 1
  )}"`;
  await fixture('routes.py', source, { parsing: { maxFileSize } });
  const intelligence = await resolveIndexArtifact(root, 'intelligence.json');
  const stored = JSON.parse(await fs.readFile(intelligence, 'utf8')) as IntelligenceData;
  const example = stored.patterns?.dependencyInjection?.primary?.canonicalExample;
  if (!example) throw Error('Expected the indexed FastAPI example');
  example.snippet = source;
  expect(example.snippet).toHaveLength(8_388_608);
  await fs.writeFile(intelligence, JSON.stringify(stored));
  await editStoredMeta((meta) => delete meta.indexingInputs);

  const restarted = await server({ parsing: { maxFileSize } });
  const patterns = async () =>
    restarted.client.callTool({ name: 'get_team_patterns', arguments: { category: 'di' } });
  expect(JSON.stringify(await patterns()).length).toBeLessThan(2048);
  await status(restarted.client, 'ready');
  const result = decode(await patterns());
  const snippet = z
    .object({
      dependencyInjection: z.object({
        primary: z.object({ canonicalExample: z.object({ snippet: z.string() }) })
      })
    })
    .parse(result.patterns).dependencyInjection.primary.canonicalExample.snippet;
  expect(result.index).toMatchObject({ status: 'ready', action: 'served' });
  expect(snippet).toHaveLength(400);
  expect(snippet).toMatch(/^….*db = Depends\(get_db\).*…$/);
}, 60000);

it.each(['startup', 'explicit incremental reindex'])(
  'reclassifies an Angular component after a generic analyzer hint through %s',
  async (mode) => {
    await createProject({
      'app.component.ts': [
        'import { Component } from "@angular/core";',
        '@Component({ selector: "app-root", template: "<p>Hello</p>" })',
        'export class AppComponent {}'
      ].join('\n')
    });
    const first = await server();
    await status(first.client, 'ready');
    const search = async (client: Client, framework?: string) =>
      decode(
        await client.callTool({
          name: 'search_codebase',
          arguments: { query: 'AppComponent', ...(framework ? { filters: { framework } } : {}) }
        })
      );
    expect((await search(first.client, 'angular')).results).toHaveLength(1);
    const angularBuild = (await readIndexMeta(root)).buildId;
    await first.client.close();

    const expectGenericIndex = async () => {
      const updated = await readIndexMeta(root);
      expect(updated.buildId).not.toBe(angularBuild);
      const indexPath = await resolveIndexArtifact(root, 'index.json');
      const { chunks } = JSON.parse(await fs.readFile(indexPath, 'utf8')) as {
        chunks: { framework: string }[];
      };
      expect(new Set(chunks.map((chunk) => chunk.framework))).toEqual(new Set(['generic']));
      expect(updated.indexingInputs?.preferredAnalyzer).toBe('generic');
    };

    const projectConfig = { analyzerHints: { analyzer: 'generic' } };
    if (mode === 'explicit incremental reindex') {
      const { home, config } = await configure(projectConfig);
      const output = execFileSync(
        process.execPath,
        ['--import', import.meta.resolve('tsx'), entrypoint, 'reindex', '--incremental', '--json'],
        {
          cwd: root,
          env: {
            ...process.env,
            CODEBASE_ROOT: root,
            CODEBASE_CONTEXT_CONFIG_PATH: config,
            HOME: home,
            USERPROFILE: home
          },
          encoding: 'utf8',
          timeout: 20000
        }
      );
      expect(JSON.parse(output)).toMatchObject({ status: 'ready' });
      await expectGenericIndex();
    }

    const restarted = await server(projectConfig);
    await status(restarted.client, 'ready');
    await expectGenericIndex();
    expect((await search(restarted.client, 'angular')).results).toEqual([]);
    expect((await search(restarted.client)).results).toEqual([
      expect.objectContaining({
        file: expect.stringMatching(/(?:^|[/\\])app\.component\.ts:/)
      })
    ]);
  },
  30000
);

it.each([
  {
    kind: 'directory',
    replace: async (source: string) => {
      await fs.unlink(source);
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, 'README.md'), 'Archived route');
    }
  },
  ...(process.platform === 'win32'
    ? []
    : [
        {
          kind: 'symlink',
          replace: async (source: string) => {
            await fs.writeFile(path.join(root, '.gitignore'), '/archived/\n');
            await fs.mkdir(path.join(root, 'archived'));
            await fs.rename(source, path.join(root, 'archived', 'routes.py'));
            await fs.symlink('archived/routes.py', source);
          }
        },
        {
          kind: 'FIFO',
          replace: async (source: string) => {
            await fs.unlink(source);
            execFileSync('mkfifo', [source]);
          }
        }
      ])
])(
  'removes FastAPI pattern examples when routes.py becomes a $kind',
  async ({ replace }) => {
    await fixture('routes.py', 'from fastapi import Depends\n\ndb = Depends(get_db)\n');
    const first = await server();
    const patterns = (client: Client) =>
      client.callTool({ name: 'get_team_patterns', arguments: { category: 'di' } });
    await status(first.client, 'ready');
    expect(JSON.stringify(await patterns(first.client))).toContain('db = Depends(get_db)');
    const oldBuild = (await readIndexMeta(root)).buildId;
    await first.client.close();

    await replace(path.join(root, 'routes.py'));
    const restarted = await server();
    expect(JSON.stringify(await patterns(restarted.client))).not.toContain('db = Depends(get_db)');
    await status(restarted.client, 'ready');
    expect((await readIndexMeta(root)).buildId).not.toBe(oldBuild);
    expect(JSON.stringify(await patterns(restarted.client))).not.toContain('routes.py');
  },
  30000
);

it.each(['throw', 'reject'] as const)(
  'reports an immediately %s launch without claiming indexing or ready',
  async (kind) => {
    await fixture();
    await corruptLocation();
    const ctx: ToolContext = {
      rootPath: root,
      paths: makePaths(root),
      indexState: { status: 'ready' },
      performIndexing: () => {
        if (kind === 'throw') throw Error('launch denied');
        return Promise.reject(Error('launch denied'));
      }
    };
    const result = await searchTool({ query: 'route' }, ctx);
    const text = result.content?.[0]?.text;
    if (!text) throw Error('Expected response');
    const value = JSON.parse(text);
    expect(value.status).toBe('error');
    expect(value.index).toMatchObject({
      status: 'error',
      confidence: 'low',
      action: 'rebuild-failed'
    });
    expect(ctx.indexState.status).toBe('error');
    expect(result.isError).toBe(true);
  }
);
