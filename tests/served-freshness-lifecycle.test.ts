import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { readIndexMeta } from '../src/core/index-meta.js';

const entrypoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const modeFixture = fileURLToPath(new URL('./helpers/index-mode-child.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');
const snippet = 'db = Depends(get_db)';
const served = { status: 'ready', confidence: 'high', action: 'served' };
const payload = z
  .object({ status: z.string(), project: z.object({ indexStatus: z.string() }) })
  .passthrough();
// The repo installs the optional peer for development. Hide it in the server
// process to exercise the same error as an npm install without that peer.
const withoutLanceDb = `data:text/javascript,${encodeURIComponent(`
  import Module from 'node:module';
  const resolve = Module._resolveFilename;
  Module._resolveFilename = function (specifier, ...args) {
    if (specifier === '@lancedb/lancedb') {
      throw Object.assign(new Error('Cannot find @lancedb/lancedb'), {
        code: 'MODULE_NOT_FOUND'
      });
    }
    return resolve.call(this, specifier, ...args);
  };
`)}`;

let fixture = '';
let client: Client | undefined;
let transport: StdioClientTransport | undefined;

afterEach(async () => {
  try {
    await client?.close();
    await transport?.close();
  } finally {
    await fs.rm(fixture, { recursive: true, force: true });
    client = undefined;
    transport = undefined;
    fixture = '';
  }
});

async function createProject(name: string) {
  const root = path.join(fixture, name);
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'routes.py'), `from fastapi import Depends\n\n${snippet}\n`);
  await fs.writeFile(path.join(root, 'catalog.ts'), 'export const catalogLookup = 1;\n');
  return root;
}

function run(root: string, args: string[], env: NodeJS.ProcessEnv) {
  execFileSync(process.execPath, ['--import', tsx, ...args], { cwd: root, env, timeout: 20000 });
}

async function connect(projects: string[], env: Record<string, string>, hideLanceDb: boolean) {
  const extraImports = hideLanceDb ? ['--import', withoutLanceDb] : [];
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [...extraImports, '--import', tsx, entrypoint, projects[0]],
    cwd: projects[0],
    env,
    stderr: 'pipe'
  });
  let stderr = '';
  transport.stderr?.on('data', (data) => {
    stderr += data.toString();
  });
  const connected = new Client({ name: 'served-freshness-lifecycle', version: '1.0.0' });
  client = connected;
  await connected.connect(transport);
  return { connected, stderr: () => stderr };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = z.object({ content: z.array(z.object({ text: z.string() })) }).parse(result)
    .content[0].text;
  return payload.parse(JSON.parse(text));
}

async function editTree(root: string) {
  await fs.writeFile(
    path.join(root, 'addedAfterHandshake.ts'),
    'export function renewalReconciliationJob() { return 2; }\n'
  );
  await fs.writeFile(path.join(root, '.gitignore'), '/routes.py\n');
}

it.each([
  { name: 'stored index edited before the first call', setup: 'stored' },
  { name: 'handshake build edited before the first call', setup: 'handshake' },
  { name: 'first of six projects edited after watcher eviction', setup: 'evicted' },
  { name: 'missing LanceDB repaired by external keyword-only reindex', setup: 'external' },
  { name: 'an external repair is stale by the time the client reads it', setup: 'stale-repair' },
  { name: 'unchanged project reuses its publication', setup: 'unchanged' }
])(
  'serves a fresh generation for $name',
  async ({ setup }) => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-served-freshness-'));
    const root = await createProject('app-1');
    const projects = [root];
    if (setup === 'evicted') {
      for (let i = 2; i <= 6; i++) projects.push(await createProject(`app-${i}`));
    }
    const config = path.join(fixture, 'server.json');
    await fs.writeFile(config, JSON.stringify({ projects: projects.map((root) => ({ root })) }));
    const home = path.join(fixture, 'home');
    await fs.mkdir(home);
    const env = {
      ...process.env,
      CODEBASE_CONTEXT_CONFIG_PATH: config,
      CODEBASE_CONTEXT_DEBOUNCE_MS: '60000',
      EMBEDDING_PROVIDER: 'transformers',
      HOME: home,
      USERPROFILE: home,
      HF_HOME: path.join(home, 'models')
    };
    const pointer = path.join(root, '.codebase-context', 'index-meta.json');
    const external = setup === 'external' || setup === 'stale-repair';
    const repair = () => run(root, [entrypoint, 'reindex', '--no-embeddings', '--json'], env);
    if (external) {
      run(root, [modeFixture, root, 'semantic'], env);
      const meta = await readIndexMeta(root);
      expect(meta.artifacts.vectorDb.embeddingEnabled).toBe(true);
      delete meta.indexingInputs;
      await fs.writeFile(pointer, JSON.stringify(meta));
    } else if (setup !== 'handshake') {
      await new CodebaseIndexer({ rootPath: root, config: { skipEmbedding: true } }).index();
    }

    const { connected, stderr } = await connect(projects, env, external);
    if (setup === 'handshake') {
      // Let the handshake build finish without making a tool call or starting its watcher.
      await expect.poll(stderr, { timeout: 15000 }).toMatch(/Complete: 2 files,/);
    }
    const before = await fs.readFile(pointer);
    if (setup === 'evicted') {
      for (const project of projects) {
        await expect
          .poll(() => call(connected, 'get_indexing_status', { project }), { timeout: 15000 })
          .toMatchObject({ status: 'ready' });
      }
    }
    if (external) {
      await expect
        .poll(() => call(connected, 'get_indexing_status', { project: root }), { timeout: 15000 })
        .toMatchObject({
          status: 'error',
          error: expect.stringMatching(/@lancedb\/lancedb.*reindex --no-embeddings/)
        });
    }

    const unchanged = setup === 'unchanged';
    if (setup === 'stale-repair') repair();
    if (!unchanged) await editTree(root);
    const patterns = () => call(connected, 'get_team_patterns', { project: root, category: 'di' });
    if (setup === 'stale-repair') {
      const stale = await fs.readFile(pointer);
      const refused = await patterns();
      expect.soft(refused).toMatchObject({
        status: 'error',
        message: expect.stringMatching(/reconnect the MCP client/i)
      });
      expect(JSON.stringify(refused)).not.toContain(snippet);
      expect(await fs.readFile(pointer)).toEqual(stale);
    }
    if (external) {
      repair();
      expect((await readIndexMeta(root)).artifacts.vectorDb.embeddingEnabled).toBe(false);
    }
    const repaired = external ? await fs.readFile(pointer) : undefined;
    const search = () =>
      call(connected, 'search_codebase', {
        project: root,
        query: unchanged ? 'catalogLookup' : 'renewalReconciliationJob'
      });
    let [result, patternResult] = await Promise.all([search(), patterns()]);
    if (!unchanged) expect.soft(JSON.stringify(patternResult)).not.toContain(snippet);
    if (
      !unchanged &&
      !external &&
      [result, patternResult].some(({ status }) => status === 'indexing')
    ) {
      await expect
        .poll(() => call(connected, 'get_indexing_status', { project: root }), { timeout: 15000 })
        .toMatchObject({ status: 'ready' });
      if (result.status === 'indexing') result = await search();
      if (patternResult.status === 'indexing') patternResult = await patterns();
    }
    const file = unchanged ? /catalog\.ts:/ : /addedAfterHandshake\.ts:/;
    expect.soft(result).toMatchObject({
      status: 'success',
      index: served,
      project: { indexStatus: 'ready' },
      results: [expect.objectContaining({ file: expect.stringMatching(file) })]
    });
    expect.soft(patternResult).toMatchObject({ status: 'success', index: served });
    if (unchanged) {
      expect(JSON.stringify(patternResult)).toContain(snippet);
      expect(await search()).toEqual(result);
      expect(await fs.readFile(pointer)).toEqual(before);
      expect(stderr()).not.toMatch(/Indexing \((?:full|incremental)\):/);
    } else {
      expect.soft(JSON.stringify(patternResult)).not.toMatch(/routes\.py|db = Depends\(get_db\)/);
      expect(await fs.readFile(pointer)).not.toEqual(before);
      if (repaired) {
        const status = await call(connected, 'get_indexing_status', { project: root });
        expect.soft(status).toMatchObject({ status: 'ready' });
        expect.soft(status).not.toHaveProperty('error');
        expect(await fs.readFile(pointer)).toEqual(repaired);
      }
    }
  },
  60000
);
