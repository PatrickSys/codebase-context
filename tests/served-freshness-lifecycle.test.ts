import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CODEBASE_CONTEXT_DIRNAME,
  INDEX_META_FILENAME
} from '../src/constants/codebase-context.js';
import { resolveIndexArtifact } from '../src/core/index-generation.js';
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

function editDuringHashing(
  root: string,
  armFile: string,
  waitForDebounce: boolean,
  sustained: boolean
) {
  // Pause the first source read after the inventory is selected. Chokidar's
  // `all` event follows the specific change event that starts the debounce.
  return `data:text/javascript,${encodeURIComponent(`
    import { existsSync, promises as fs } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    import chokidar from ${JSON.stringify(import.meta.resolve('chokidar'))};

    const source = ${JSON.stringify(path.join(root, 'catalog.ts'))};
    const ignoreFile = ${JSON.stringify(path.join(root, '.gitignore'))};
    const armFile = ${JSON.stringify(armFile)};
    const sustained = ${sustained};
    const editedFile = sustained ? source : ignoreFile;
    let catalogValue = 0;
    let reportChange;
    const watch = chokidar.watch;
    chokidar.watch = (...args) => watch(...args).on('all', (event, file) => {
      if (event === 'change' && file === editedFile) reportChange?.();
    });

    const readFile = fs.readFile;
    fs.readFile = async (file, ...args) => {
      if (file === source && args[0] === 'utf-8' && existsSync(armFile)) {
        const changed = new Promise((resolve) => { reportChange = resolve; });
        if (sustained) {
          await fs.writeFile(source, 'export const catalogLookup = ' + ++catalogValue + ';\\n');
        } else {
          await fs.unlink(armFile);
          await fs.appendFile(ignoreFile, '/routes.py\\n');
        }
        await changed;
        if (${waitForDebounce}) await delay(Number(process.env.CODEBASE_CONTEXT_DEBOUNCE_MS));
        console.error('Observed ' + (sustained ? 'catalog.ts' : '.gitignore') + ' edit during source hashing');
      }
      return readFile(file, ...args);
    };
  `)}`;
}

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

async function connect(projects: string[], env: Record<string, string>, imports: string[]) {
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      ...imports.flatMap((preload) => ['--import', preload]),
      '--import',
      tsx,
      entrypoint,
      projects[0]
    ],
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

async function readToolPayload(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
  timeout?: number
): Promise<unknown> {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
  const text = z.object({ content: z.array(z.object({ text: z.string() })) }).parse(result)
    .content[0].text;
  return JSON.parse(text);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
  timeout?: number
) {
  return payload.parse(await readToolPayload(client, name, args, timeout));
}

async function editTree(root: string) {
  await fs.writeFile(
    path.join(root, 'addedAfterHandshake.ts'),
    'export function renewalReconciliationJob() { return 2; }\n'
  );
  await fs.writeFile(path.join(root, '.gitignore'), '/routes.py\n');
}

const publicationDamage = [
  { damage: 'deleted', artifact: INDEX_META_FILENAME },
  { damage: 'corrupt', artifact: INDEX_META_FILENAME },
  { damage: 'corrupt', artifact: 'index.json' },
  { damage: 'deleted', artifact: 'index/index-build.json' },
  { damage: 'corrupt', artifact: 'manifest.json' }
];

it.each([
  ...['after serving a build', 'after external replacement', 'during external repair'].flatMap(
    (publication) => publicationDamage.map((damage) => ({ ...damage, publication }))
  ),
  ...[
    { damage: 'deleted', artifact: 'index.json' },
    { damage: 'deleted', artifact: 'index' },
    { damage: 'corrupt', artifact: 'index/index-build.json' },
    { damage: 'corrupt', artifact: 'intelligence.json' },
    { damage: 'corrupt', artifact: 'relationships.json' },
    { damage: 'corrupt', artifact: 'health.json' },
    { damage: 'deleted', artifact: 'manifest.json' }
  ].map((damage) => ({ ...damage, publication: 'after serving a build' })),
  { damage: 'corrupt', artifact: 'index.json', publication: 'after a rejected replacement' },
  { damage: 'corrupt', artifact: 'index.json', publication: 'at generation capacity' },
  { damage: 'deleted', artifact: INDEX_META_FILENAME, publication: 'without a configured mode' }
])(
  'auto-heals $damage $artifact $publication',
  async ({ damage, artifact, publication }) => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-served-freshness-'));
    const root = await fs.realpath(await createProject('app-1'));
    const config = path.join(fixture, 'server.json');
    const unconfigured = publication === 'without a configured mode';
    await fs.writeFile(
      config,
      JSON.stringify({ projects: [{ root, skipEmbedding: unconfigured ? undefined : true }] })
    );
    const home = path.join(fixture, 'home');
    await fs.mkdir(home);
    await new CodebaseIndexer({ rootPath: root, config: { skipEmbedding: true } }).index();
    const env = {
      ...process.env,
      CODEBASE_CONTEXT_CONFIG_PATH: config,
      CODEBASE_CONTEXT_DEBOUNCE_MS: '60000',
      EMBEDDING_PROVIDER: 'transformers',
      HOME: home,
      USERPROFILE: home
    };
    const repairing = publication === 'during external repair';
    const rejectReplacement = repairing || publication === 'after a rejected replacement';
    const { connected, stderr } = await connect(
      [root],
      env,
      rejectReplacement ? [withoutLanceDb] : []
    );
    const search = () =>
      readToolPayload(connected, 'search_codebase', {
        query: 'catalogLookup',
        mode: 'full',
        includeSnippets: true
      });
    const oldSource = 'export const catalogLookup = 1;';
    const expectedResult = (source: string) => ({
      status: 'success',
      index: served,
      project: { indexStatus: 'ready' },
      results: [
        expect.objectContaining({
          file: expect.stringMatching(/catalog\.ts:/),
          snippet: expect.stringContaining(source)
        })
      ]
    });
    await expect.poll(search, { timeout: 15000 }).toMatchObject(expectedResult(oldSource));
    const original = await readIndexMeta(root);
    const atCapacity = publication === 'at generation capacity';
    const generations = path.dirname(path.dirname(await resolveIndexArtifact(root, 'index.json')));
    const unknownGenerations = [
      path.join(generations, 'unknown-a'),
      path.join(generations, 'unknown-b')
    ];
    if (atCapacity) {
      for (const directory of unknownGenerations) await fs.mkdir(directory);
    }
    const publishReplacement = () =>
      run(root, [entrypoint, 'reindex', '--no-embeddings', '--json'], env);
    if (rejectReplacement) {
      run(root, [modeFixture, root, 'semantic'], env);
      expect(await search()).toMatchObject({
        status: 'error',
        message: expect.stringContaining('@lancedb/lancedb')
      });
      if (repairing) {
        // Free the superseded build so metadata recovery has room to publish.
        await fs.rm(path.dirname(await resolveIndexArtifact(root, 'index.json', original)), {
          recursive: true
        });
      }
    }
    if (publication === 'after external replacement' || repairing) {
      publishReplacement();
      expect((await readIndexMeta(root)).buildId).not.toBe(original.buildId);
    }
    const { buildId } = await readIndexMeta(root);

    const metadata = artifact === INDEX_META_FILENAME;
    const target = metadata
      ? path.join(root, CODEBASE_CONTEXT_DIRNAME, INDEX_META_FILENAME)
      : artifact === 'index/index-build.json'
        ? path.join(await resolveIndexArtifact(root, 'index'), 'index-build.json')
        : await resolveIndexArtifact(root, artifact);
    await fs.access(target);
    if (damage === 'deleted') await fs.rm(target, { recursive: true });
    else await fs.writeFile(target, '{');

    // Keep replacement and repair damage independent of source edits.
    const editSource = metadata && publication === 'after serving a build';
    const freshSource = editSource ? 'export const catalogLookup = 42;' : oldSource;
    if (editSource) await fs.writeFile(path.join(root, 'catalog.ts'), `${freshSource}\n`);

    const blocked = await search();
    expect(blocked).toMatchObject({
      status: 'indexing',
      index: { status: 'indexing', confidence: 'low', action: 'rebuild-started' }
    });
    expect(blocked).not.toHaveProperty('results');
    expect(JSON.stringify(blocked)).not.toContain(oldSource);
    if (unconfigured || atCapacity) {
      const safeguard = unconfigured
        ? 'Cannot recover embedding mode safely'
        : 'occupy the three-generation capacity';
      await expect
        .poll(() => call(connected, 'get_indexing_status', { project: root }), { timeout: 15000 })
        .toMatchObject({
          status: 'error',
          error: expect.stringContaining(safeguard)
        });
      expect(await search()).toMatchObject({
        status: 'error',
        message: expect.stringContaining(safeguard)
      });
      expect(stderr().match(/Indexing \(full\):/g)).toHaveLength(1);
      if (atCapacity) {
        for (const directory of unknownGenerations) await fs.rmdir(directory);
      }
      publishReplacement();
    }
    await expect
      .poll(() => call(connected, 'get_indexing_status', { project: root }), { timeout: 15000 })
      .toMatchObject({ status: 'ready' });
    expect(await search()).toMatchObject(expectedResult(freshSource));
    const recovered = await readIndexMeta(root);
    expect(recovered.buildId).not.toBe(buildId);
    expect(recovered.buildId).not.toBe(original.buildId);
  },
  60000
);

it.each([
  { name: 'stored index edited before the first call', setup: 'stored' },
  { name: 'handshake build edited before the first call', setup: 'handshake' },
  { name: 'first of six projects edited after watcher eviction', setup: 'evicted' },
  { name: 'missing LanceDB repaired by external keyword-only reindex', setup: 'external' },
  { name: 'an external repair is stale by the time the client reads it', setup: 'stale-repair' },
  { name: 'sources edited during verification of an external repair', setup: 'repair-race' },
  { name: 'sources edited during normal startup verification', setup: 'startup-race' },
  { name: 'sources edited throughout verification', setup: 'sustained-edits' },
  { name: 'unchanged project reuses its publication', setup: 'unchanged' }
])(
  'serves a fresh generation for $name',
  async ({ setup }) => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-served-freshness-'));
    const root = await fs.realpath(await createProject('app-1'));
    const projects = [root];
    if (setup === 'evicted') {
      for (let i = 2; i <= 6; i++) projects.push(await createProject(`app-${i}`));
    }
    const config = path.join(fixture, 'server.json');
    await fs.writeFile(config, JSON.stringify({ projects: projects.map((root) => ({ root })) }));
    const home = path.join(fixture, 'home');
    await fs.mkdir(home);
    const repairRace = setup === 'repair-race';
    const verificationRace = repairRace || setup === 'startup-race';
    const sustainedEdits = setup === 'sustained-edits';
    const armFile = path.join(fixture, 'edit-during-verification');
    if (verificationRace) await fs.writeFile(path.join(root, '.gitignore'), '');
    const catalog = path.join(root, 'catalog.ts');
    if (sustainedEdits) await fs.writeFile(catalog, 'export const catalogLookup = 0;\n');
    const env = {
      ...process.env,
      CODEBASE_CONTEXT_CONFIG_PATH: config,
      CODEBASE_CONTEXT_DEBOUNCE_MS: repairRace ? '2000' : '60000',
      EMBEDDING_PROVIDER: 'transformers',
      HOME: home,
      USERPROFILE: home,
      HF_HOME: path.join(home, 'models')
    };
    const pointer = path.join(root, '.codebase-context', 'index-meta.json');
    const external = setup === 'external' || setup === 'stale-repair' || repairRace;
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

    const imports = external ? [withoutLanceDb] : [];
    if (verificationRace || sustainedEdits) {
      imports.push(editDuringHashing(root, armFile, repairRace, sustainedEdits));
    }
    const { connected, stderr } = await connect(projects, env, imports);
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

    const patterns = (timeout?: number) =>
      call(connected, 'get_team_patterns', { project: root, category: 'di' }, timeout);
    const status = (timeout?: number) =>
      call(connected, 'get_indexing_status', { project: root }, timeout);
    if (sustainedEdits) {
      await fs.writeFile(armFile, '');
      const requestTimeout = 6000;
      const observedEdit = 'Observed catalog.ts edit during source hashing';
      const [first, duringEdits] = await Promise.all([
        patterns(requestTimeout),
        expect
          .poll(stderr, { timeout: requestTimeout })
          .toContain(observedEdit)
          .then(() => status(requestTimeout))
      ]).catch((error: unknown) => {
        const edits = stderr().split(observedEdit).length - 1;
        throw new Error(`Patterns and status requests failed after ${edits} catalog.ts edits`, {
          cause: error
        });
      });
      expect(first).toMatchObject({ status: 'indexing', project: { indexStatus: 'indexing' } });
      expect(first).not.toMatchObject({ index: served });
      expect(JSON.stringify(first)).not.toContain(snippet);
      expect(duringEdits).toMatchObject({ status: 'indexing' });

      await fs.unlink(armFile);
      await expect.poll(() => status(), { timeout: 15000 }).toMatchObject({ status: 'ready' });
      const latest = (await fs.readFile(catalog, 'utf-8')).trim();
      const result = await call(connected, 'search_codebase', {
        project: root,
        query: 'catalogLookup',
        mode: 'full',
        includeSnippets: true
      });
      expect(result).toMatchObject({
        status: 'success',
        index: served,
        project: { indexStatus: 'ready' },
        results: [
          expect.objectContaining({
            file: expect.stringMatching(/catalog\.ts:/),
            snippet: expect.stringContaining(latest)
          })
        ]
      });
      expect(await fs.readFile(pointer)).not.toEqual(before);
      return;
    }
    if (verificationRace) {
      if (repairRace) repair();
      const verifying = await fs.readFile(pointer);
      await fs.writeFile(armFile, '');
      const first = await patterns();
      expect(stderr()).toContain('Observed .gitignore edit during source hashing');
      expect.soft(JSON.stringify(first)).not.toContain(snippet);
      if (repairRace) {
        expect.soft(first).toMatchObject({ status: 'error' });
        expect.soft(await status()).toMatchObject({ status: 'error' });
        expect.soft(JSON.stringify(await patterns())).not.toContain(snippet);
        expect(await fs.readFile(pointer)).toEqual(verifying);
        repair();
      } else {
        expect.soft(first).toMatchObject({ status: 'indexing' });
      }
      await expect.poll(() => status(), { timeout: 15000 }).toMatchObject({ status: 'ready' });
      const refreshed = await patterns();
      expect(refreshed).toMatchObject({ status: 'success', index: served });
      expect(JSON.stringify(refreshed)).not.toMatch(/routes\.py|db = Depends\(get_db\)/);
      expect(await fs.readFile(pointer)).not.toEqual(verifying);
      return;
    }

    const unchanged = setup === 'unchanged';
    if (setup === 'stale-repair') repair();
    if (!unchanged) await editTree(root);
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
