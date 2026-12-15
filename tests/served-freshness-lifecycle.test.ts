import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

async function connect(
  projects: string[],
  env: Record<string, string>,
  imports: string[],
  args: string[] = []
) {
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      ...imports.flatMap((preload) => ['--import', preload]),
      '--import',
      tsx,
      entrypoint,
      ...args,
      ...projects.slice(0, 1)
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
      // A semantic replacement now selects the configured keyword rebuild
      // even without LanceDB. Block its writer to exercise a real rejection.
      const writers = path.join(root, CODEBASE_CONTEXT_DIRNAME, '.writers');
      await fs.rmdir(writers);
      await fs.writeFile(writers, 'blocked');
      try {
        expect(await search()).toMatchObject({
          status: 'indexing',
          index: { action: 'rebuild-started' }
        });
        await expect
          .poll(() => call(connected, 'get_indexing_status', { project: root }), { timeout: 15000 })
          .toMatchObject({ status: 'error', error: expect.stringContaining('.writers') });
      } finally {
        await fs.unlink(writers);
      }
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

// Observe delivery, not the time the test issued a write. The hooks below never
// synthesize events. The optional barrier holds analysis until a delayed event arrives.
const observeWatcher = `data:text/javascript,${encodeURIComponent(`
  import chokidar from ${JSON.stringify(import.meta.resolve('chokidar'))};
  import { promises as fs } from 'node:fs';
  import { basename } from 'node:path';
  const changed = Promise.withResolvers();
  const watch = chokidar.watch;
  chokidar.watch = (...args) => watch(...args).on('all', (event, file) => {
    console.error('Delivered', event, basename(file));
    if (basename(file) === 'catalog.ts') changed.resolve();
  });
  const access = fs.access;
  fs.access = async (file, ...args) => {
    await access(file, ...args);
    if (basename(file) === 'index.json') setImmediate(() => console.error('Checked stored index'));
  };
  if (process.env.WAIT_FOR_CHANGE) {
    const read = fs.readFile;
    fs.readFile = async (file, ...args) => {
      const result = await read(file, ...args);
      if (typeof file === 'string' && basename(file) === 'catalog.ts' && !args.length) {
        await changed.promise;
      }
      return result;
    };
  }
`)}`;
const needsPermissions = process.platform === 'win32' || process.getuid?.() === 0;
const poll = { timeout: 15000 };

describe('publication lifecycle', { timeout: 60000 }, () => {
  let root: string;
  let dir: string;
  let pointer: string;
  let catalog: string;
  let routes: string;
  let env: Record<string, string>;

  beforeEach(async () => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-publication-'));
    root = await fs.realpath(await createProject('app'));
    dir = path.join(root, CODEBASE_CONTEXT_DIRNAME);
    pointer = path.join(dir, INDEX_META_FILENAME);
    catalog = path.join(root, 'catalog.ts');
    routes = path.join(root, 'routes.py');
    const home = path.join(fixture, 'home');
    await fs.mkdir(home);
    env = {
      ...process.env,
      CODEBASE_CONTEXT_CONFIG_PATH: path.join(fixture, 'config.json'),
      CODEBASE_CONTEXT_DEBOUNCE_MS: '1500',
      EMBEDDING_PROVIDER: 'transformers',
      HOME: home,
      USERPROFILE: home,
      HF_HOME: path.join(home, 'models')
    };
  });

  const publish = () =>
    new CodebaseIndexer({ rootPath: root, config: { skipEmbedding: true } }).index();
  const semantic = () => run(root, [modeFixture, root, 'semantic'], env);
  const edit = (value: number) => fs.writeFile(catalog, `export const catalogLookup = ${value};\n`);
  async function flatten() {
    const generation = path.dirname(await resolveIndexArtifact(root, 'index.json'));
    await fs.cp(generation, dir, { recursive: true });
    expect((await readIndexMeta(root)).artifacts.keywordIndex.path).toBe('index.json');
  }
  async function open(options: { preserveMode?: boolean; evict?: boolean } = {}) {
    const roots = [root];
    if (options.evict) {
      for (let i = 0; i < 5; i++) {
        const other = await createProject(`other-${i}`);
        await new CodebaseIndexer({ rootPath: other, config: { skipEmbedding: true } }).index();
        roots.push(other);
      }
    }
    const projects = roots.map((root) => ({
      root,
      skipEmbedding: options.preserveMode ? undefined : true
    }));
    await fs.writeFile(env.CODEBASE_CONTEXT_CONFIG_PATH, JSON.stringify({ projects }));
    const { connected, stderr } = await connect(roots, env, [observeWatcher, withoutLanceDb]);
    const tool = (name: string, args = {}) => call(connected, name, { project: root, ...args });
    const status = () => tool('get_indexing_status');
    const patterns = () => tool('get_team_patterns', { category: 'di' });
    const context = async (uri = 'codebase://context') =>
      (await connected.readResource({ uri })).contents[0].text;
    const ready = () =>
      expect
        .poll(status, poll)
        .toMatchObject({ status: 'ready', project: { indexStatus: 'ready' } });
    const wait = (text: string) => expect.poll(stderr, poll).toContain(text);
    const evict = async () => {
      for (const project of roots.slice(1)) {
        await expect
          .poll(() => tool('get_indexing_status', { project }), poll)
          .toMatchObject({ status: 'ready' });
      }
    };
    return { connected, tool, status, patterns, context, ready, wait, stderr, evict };
  }

  it.for(['flat ignore', 'offline flat deletion', 'failed hash'])(
    'removes a stale example after %s',
    async (scenario, { skip }) => {
      if (scenario === 'failed hash' && needsPermissions) skip();
      const original = await publish();
      if (scenario !== 'failed hash') await flatten();
      if (scenario === 'offline flat deletion') await fs.unlink(routes);
      const s = await open();
      if (scenario !== 'offline flat deletion') {
        expect(JSON.stringify(await s.patterns())).toContain(snippet);
        if (scenario === 'flat ignore') {
          await fs.writeFile(path.join(root, '.gitignore'), '/routes.py\n');
          await s.wait('Delivered add .gitignore');
        } else {
          await fs.writeFile(routes, 'count = 9\n');
          await fs.chmod(routes, 0);
          await expect.poll(s.stderr, poll).toMatch(/Delivered \w+ routes\.py/);
        }
      }
      expect(JSON.stringify(await s.patterns())).not.toContain(snippet);
      await s.ready();
      expect((await readIndexMeta(root)).buildId).not.toBe(original.buildId);
      const result = await s.patterns();
      expect(result).toMatchObject({ status: 'success', index: served });
      expect(JSON.stringify(result)).not.toContain(snippet);
    }
  );

  it.skipIf(needsPermissions)(
    'rechecks a newly included file whose hash could not be read',
    async () => {
      const ignore = path.join(root, '.gitignore');
      await fs.writeFile(ignore, '/routes.py\n');
      await fs.chmod(routes, 0);
      const original = await publish();
      const s = await open();
      await s.ready();
      await fs.writeFile(ignore, '');
      await s.wait('Delivered change .gitignore');
      expect(await s.patterns()).toMatchObject({ status: 'indexing' });
      await s.ready();
      expect((await readIndexMeta(root)).buildId).not.toBe(original.buildId);
      expect(JSON.stringify(await s.patterns())).not.toContain(snippet);
    }
  );

  it.skipIf(needsPermissions).each(['initial', 'automatic', 'broken manifest', 'evicted manual'])(
    'retries a failed %s build on the next event without a reader',
    async (scenario) => {
      const writers = path.join(dir, '.writers');
      const first = scenario === 'initial';
      const manual = scenario === 'evicted manual';
      if (first) {
        await fs.mkdir(dir);
        await fs.mkdir(writers, { mode: 0o555 });
      } else await publish();
      env.CODEBASE_CONTEXT_DEBOUNCE_MS = '300';
      const s = await open({ evict: manual });
      if (!first) {
        await s.ready();
        await fs.chmod(writers, 0o555);
        if (manual) await s.tool('refresh_index', { skipEmbedding: true });
        else await edit(2);
      }
      try {
        await s.wait('Indexing failed:');
        expect(await s.status()).toMatchObject({
          status: 'error',
          error: expect.stringContaining('EACCES')
        });
      } finally {
        await fs.chmod(writers, 0o755);
      }
      if (manual) {
        await s.evict();
        await s.patterns();
      }
      if (scenario === 'broken manifest')
        await fs.writeFile(await resolveIndexArtifact(root, 'manifest.json'), '{');
      const start = s.stderr().length;
      if (manual || scenario === 'broken manifest') await fs.unlink(routes);
      else await edit(first ? 4 : 3);
      await expect.poll(() => s.stderr().slice(start), poll).toContain('Delivered ');
      await expect.poll(() => s.stderr().slice(start), poll).toContain('Complete:');
      await s.ready();
      if (manual || scenario === 'broken manifest')
        expect(JSON.stringify(await s.patterns())).not.toContain(snippet);
      else
        expect(
          JSON.stringify(
            await s.tool('search_codebase', {
              query: 'catalogLookup',
              mode: 'full',
              includeSnippets: true
            })
          )
        ).toContain(`catalogLookup = ${first ? 4 : 3}`);
    }
  );

  it.skipIf(needsPermissions)(
    'retries when an early status refresh fails before debounce',
    async () => {
      await publish();
      env.CODEBASE_CONTEXT_DEBOUNCE_MS = '3000';
      const s = await open();
      await s.ready();
      const writers = path.join(dir, '.writers');
      await fs.chmod(writers, 0o555);
      try {
        await edit(3);
        await s.wait('Delivered change catalog.ts');
        expect(await s.status()).toMatchObject({ status: 'indexing' });
        await s.wait('Indexing failed:');
      } finally {
        await fs.chmod(writers, 0o755);
      }
      await s.wait('Complete:');
      expect(s.stderr().match(/Indexing \(incremental\)/g)).toHaveLength(2);
      await s.ready();
    }
  );

  it('can retry a stale external repair without a new source event', async () => {
    const removeInputs = async () => {
      const meta = await readIndexMeta(root);
      delete meta.indexingInputs;
      await fs.writeFile(pointer, JSON.stringify(meta));
    };
    semantic();
    await removeInputs();
    const s = await open({ preserveMode: true });
    await expect
      .poll(s.status, poll)
      .toMatchObject({ status: 'error', error: expect.stringContaining('@lancedb/lancedb') });
    const replacement = await publish();
    await removeInputs();
    expect(JSON.stringify(await s.patterns())).not.toContain(snippet);
    await s.ready();
    expect((await readIndexMeta(root)).buildId).not.toBe(replacement.buildId);
    expect(await s.patterns()).toMatchObject({ status: 'success', index: served });
  });

  it('lets the pending event finish a stale external repair', async () => {
    semantic();
    const meta = await readIndexMeta(root);
    delete meta.indexingInputs;
    await fs.writeFile(pointer, JSON.stringify(meta));
    const s = await open({ preserveMode: true });
    await expect
      .poll(s.status, poll)
      .toMatchObject({ status: 'error', error: expect.stringContaining('@lancedb/lancedb') });
    const repair = await publish();
    await fs.unlink(routes);
    await s.wait('Delivered unlink routes.py');
    expect(JSON.stringify(await s.patterns())).not.toContain(snippet);
    await s.wait('Complete:');
    await s.ready();
    expect((await readIndexMeta(root)).buildId).not.toBe(repair.buildId);
    expect(JSON.stringify(await s.patterns())).not.toContain(snippet);
  });

  it.each(['directory', 'pointer', 'malformed pointer', 'keyword file'])(
    'repairs a lost %s between handshake and first use',
    async (damage) => {
      await fs.writeFile(catalog, 'export interface CatalogEntry { id: number }\n');
      const original = await publish();
      const s = await open();
      await s.wait('Checked stored index');
      if (damage === 'directory') await fs.rm(dir, { recursive: true });
      if (damage === 'pointer') await fs.unlink(pointer);
      if (damage === 'malformed pointer') await fs.writeFile(pointer, '{');
      if (damage === 'keyword file')
        await fs.unlink(await resolveIndexArtifact(root, 'index.json'));
      const first = await s.status();
      expect(first).toMatchObject({ status: 'indexing', project: { indexStatus: 'indexing' } });
      await s.context();
      await s.ready();
      expect((await readIndexMeta(root)).buildId).not.toBe(original.buildId);
      expect(await s.context()).toContain('CatalogEntry');
      expect(s.stderr().match(/Indexing \(full\)/g)).toHaveLength(1);
    }
  );

  it.skipIf(needsPermissions)(
    'keeps memory and manual repair available when watching fails',
    async () => {
      const old = await publish();
      const s = await open();
      await s.ready();
      const closed = path.join(root, 'closed');
      await fs.mkdir(closed, { mode: 0 });
      try {
        await s.wait('[file-watcher] error:');
        await fs.unlink(routes);
        expect(await s.tool('get_memory')).toMatchObject({ status: 'success' });
        expect(await s.tool('refresh_index', { skipEmbedding: true })).toMatchObject({
          status: 'started',
          mode: 'full'
        });
        await s.wait('Complete:');
        expect((await readIndexMeta(root)).buildId).not.toBe(old.buildId);
        expect(await s.patterns()).toMatchObject({
          status: 'error',
          project: { indexStatus: 'error' }
        });
        expect(await s.status()).toMatchObject({
          status: 'error',
          project: { indexStatus: 'error' }
        });
      } finally {
        await fs.chmod(closed, 0o755);
      }
      await s.ready();
      expect(JSON.stringify(await s.patterns())).not.toContain(snippet);
    }
  );

  it.skipIf(needsPermissions)('accepts HTTP initialize after a real watcher failure', async () => {
    await publish();
    const closed = path.join(root, 'closed');
    await fs.mkdir(closed, { mode: 0 });
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('No loopback port');
    socket.close();
    await once(socket, 'close');
    const child = spawn(
      process.execPath,
      ['--import', tsx, entrypoint, root, '--http', '--port', String(address.port)],
      { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let stderr = '';
    child.stderr.on('data', (bytes) => {
      stderr += String(bytes);
    });
    try {
      await expect.poll(() => stderr, poll).toContain('EACCES');
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'watcher-test', version: '1' }
          }
        })
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('serverInfo');
      expect(stderr).not.toContain('Fatal:');
    } finally {
      if (child.exitCode === null) {
        child.kill();
        await once(child, 'exit');
      }
      await fs.chmod(closed, 0o755);
    }
  });

  it.each(['explicit keyword', 'evicted keyword', 'implicit semantic', 'flat'])(
    'classifies a replacement with %s mode',
    async (scenario) => {
      await publish();
      const s = await open({
        preserveMode: scenario === 'implicit semantic',
        evict: scenario === 'evicted keyword'
      });
      expect(await s.patterns()).toMatchObject({ status: 'success' });
      await s.evict();
      if (scenario === 'flat') {
        await publish();
        await flatten();
      } else semantic();
      const replacement = await readIndexMeta(root);
      const first = await s.patterns();
      if (scenario.endsWith('keyword')) {
        expect(first).toMatchObject({ status: 'indexing', index: { action: 'rebuild-started' } });
        await s.ready();
        expect((await readIndexMeta(root)).artifacts.vectorDb.embeddingEnabled).toBe(false);
      } else {
        expect(first).toMatchObject({ status: 'success', index: served });
        expect(await readIndexMeta(root)).toEqual(replacement);
        expect(s.stderr()).not.toContain('Indexing (');
      }
      expect(await s.patterns()).toMatchObject({
        status: 'success',
        project: { indexStatus: 'ready' }
      });
    }
  );

  it.each(['index.json', 'manifest.json', 'crossed index'])(
    'checks a warmed replacement for %s damage on context reads',
    async (artifact) => {
      await fs.writeFile(catalog, 'export interface BeforeReplacement { name: string }\n');
      await publish();
      const old = await resolveIndexArtifact(root, 'index.json');
      const s = await open();
      expect(await s.context()).toContain('BeforeReplacement');
      await fs.writeFile(catalog, 'export interface AfterReplacement { rev: number }\n');
      await s.wait('Delivered change catalog.ts');
      const replacement = await publish();
      expect(await s.context()).toContain('AfterReplacement');
      if (artifact === 'crossed index')
        await fs.copyFile(old, await resolveIndexArtifact(root, 'index.json'));
      else await fs.writeFile(await resolveIndexArtifact(root, artifact), '{');
      const uris = ['codebase://context', 'codebase://context/full'].flatMap((uri) => [
        uri,
        uri + '/project/' + encodeURIComponent(root)
      ]);
      const maps = await Promise.all(uris.map(s.context));
      expect(maps.join('\n')).not.toContain('BeforeReplacement');
      expect(maps.join('\n')).toMatch(/rebuild|build in progress/i);
      await s.ready();
      expect((await readIndexMeta(root)).buildId).not.toBe(replacement.buildId);
      expect(await s.context()).toContain('AfterReplacement');
      await fs.unlink(routes);
      await s.wait('Delivered unlink routes.py');
      expect(JSON.stringify(await s.patterns())).not.toContain(snippet);
      await s.ready();
    }
  );

  it.each(['get_memory', 'get_style_guide'])(
    'auto-refreshes edits after a first call to %s',
    async (name) => {
      await fs.writeFile(
        path.join(root, 'STYLE_GUIDE.md'),
        '## Naming\n\nUse descriptive names.\n'
      );
      const original = await publish();
      const s = await open();
      expect(await call(s.connected, name)).toMatchObject({ status: 'success' });
      expect((await readIndexMeta(root)).buildId).toBe(original.buildId);

      await edit(3);
      await expect
        .poll(async () => (await readIndexMeta(root)).buildId, poll)
        .not.toBe(original.buildId);
      expect(await fs.readFile(await resolveIndexArtifact(root, 'index.json'), 'utf-8')).toContain(
        'export const catalogLookup = 3;'
      );
    }
  );

  it('auto-refreshes edits after a first-call manual build', async () => {
    await publish();
    const s = await open();
    expect(await s.tool('refresh_index', { skipEmbedding: true })).toMatchObject({
      status: 'started',
      mode: 'full'
    });
    await s.wait('Complete:');
    const manualBuild = (await readIndexMeta(root)).buildId;

    await edit(3);
    await expect.poll(async () => (await readIndexMeta(root)).buildId, poll).not.toBe(manualBuild);
    expect(await fs.readFile(await resolveIndexArtifact(root, 'index.json'), 'utf-8')).toContain(
      'export const catalogLookup = 3;'
    );
  });

  it('auto-refreshes edits after a first refresh rejected for missing semantic peers', async () => {
    const original = await publish();
    const s = await open({ preserveMode: true });
    expect(
      await s.connected.callTool({ name: 'refresh_index', arguments: { skipEmbedding: false } })
    ).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('@lancedb/lancedb') }]
    });
    expect((await readIndexMeta(root)).buildId).toBe(original.buildId);

    await edit(3);
    await expect
      .poll(async () => (await readIndexMeta(root)).buildId, poll)
      .not.toBe(original.buildId);
    expect(await fs.readFile(await resolveIndexArtifact(root, 'index.json'), 'utf-8')).toContain(
      'export const catalogLookup = 3;'
    );
    expect((await readIndexMeta(root)).artifacts.vectorDb.embeddingEnabled).toBe(false);
  });

  it('auto-refreshes edits after a first refresh rejected during the startup build', async () => {
    const release = path.join(fixture, 'finish-startup');
    const pauseBuild = `data:text/javascript,${encodeURIComponent(`
      import { existsSync, promises as fs } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      const readFile = fs.readFile;
      fs.readFile = async (file, ...args) => {
        if (file === ${JSON.stringify(catalog)} && !existsSync(${JSON.stringify(release)})) {
          console.error('Paused initial build');
          while (!existsSync(${JSON.stringify(release)})) await delay(25);
        }
        return readFile(file, ...args);
      };
    `)}`;
    const { connected, stderr } = await connect([root], env, [pauseBuild]);
    await expect.poll(stderr, poll).toContain('Paused initial build');
    expect(await connected.callTool({ name: 'refresh_index', arguments: {} })).toMatchObject({
      isError: true,
      content: [
        { type: 'text', text: expect.stringContaining('An index build is already running') }
      ]
    });
    await fs.writeFile(release, '');
    await expect.poll(stderr, poll).toContain('Complete:');
    const initialBuild = (await readIndexMeta(root)).buildId;
    expect(await fs.readFile(await resolveIndexArtifact(root, 'index.json'), 'utf-8')).toContain(
      'export const catalogLookup = 1;'
    );

    await edit(3);
    await expect.poll(async () => (await readIndexMeta(root)).buildId, poll).not.toBe(initialBuild);
    expect(await fs.readFile(await resolveIndexArtifact(root, 'index.json'), 'utf-8')).toContain(
      'export const catalogLookup = 3;'
    );
  });

  it.each(['first call', 'warm project with a pattern read'])(
    'reports a failed manual refresh on a %s until recovery',
    async (scenario) => {
      const original = await publish();
      const s = await open();
      const warm = scenario !== 'first call';
      if (warm) await s.ready();
      const writers = path.join(dir, '.writers');
      await fs.rmdir(writers);
      await fs.writeFile(writers, 'blocked');

      expect(await s.tool('refresh_index', { skipEmbedding: true })).toMatchObject({
        status: 'started',
        mode: 'full'
      });
      await s.wait('Indexing failed:');
      if (warm) expect(await s.patterns()).toMatchObject({ status: 'success', index: served });
      const failure = {
        status: 'error',
        error: expect.stringContaining('.writers'),
        project: { indexStatus: 'error' }
      };
      expect(await s.status()).toMatchObject(failure);
      expect((await readIndexMeta(root)).buildId).toBe(original.buildId);
      await fs.unlink(writers);
      expect(await s.status()).toMatchObject(failure);

      if (warm) await publish();
      else {
        expect(await s.tool('refresh_index', { skipEmbedding: true })).toMatchObject({
          status: 'started'
        });
        await s.wait('Complete:');
      }
      await s.ready();
      expect(await s.status()).not.toHaveProperty('error');
      expect((await readIndexMeta(root)).buildId).not.toBe(original.buildId);
    }
  );

  it.each(['keyword', 'semantic'])(
    'honors manual full refresh during %s debounce',
    async (mode) => {
      if (mode === 'semantic') semantic();
      else await publish();
      env.CODEBASE_CONTEXT_DEBOUNCE_MS = '60000';
      const s = await open({ preserveMode: true });
      expect(JSON.stringify(await s.patterns())).toContain(snippet);
      await fs.unlink(routes);
      await s.wait('Delivered unlink routes.py');
      expect(await s.tool('refresh_index', { skipEmbedding: true })).toMatchObject({
        status: 'started',
        mode: 'full'
      });
      await s.ready();
      expect((await readIndexMeta(root)).artifacts.vectorDb.embeddingEnabled).toBe(false);
      expect(s.stderr()).not.toContain('Indexing (incremental)');
      expect(JSON.stringify(await s.patterns())).not.toContain(snippet);
    }
  );

  it('accepts restored bytes under the same build ID after repair failed', async () => {
    await publish();
    const s = await open();
    await s.ready();
    const replacement = await publish();
    expect(await s.patterns()).toMatchObject({ status: 'success', index: served });
    const target = await resolveIndexArtifact(root, 'index.json');
    const original = await fs.readFile(target);
    const writers = path.join(dir, '.writers');
    await fs.rmdir(writers);
    await fs.writeFile(writers, 'blocked');
    await fs.writeFile(target, '{');
    expect(
      await readToolPayload(s.connected, 'get_team_patterns', { category: 'di' })
    ).toMatchObject({ status: 'indexing' });
    await s.wait('Indexing failed:');
    await fs.unlink(writers);
    await fs.writeFile(target, original);
    expect(await s.patterns()).toMatchObject({
      status: 'success',
      index: served,
      project: { indexStatus: 'ready' }
    });
    expect((await readIndexMeta(root)).buildId).toBe(replacement.buildId);
  });

  it('lets memory read through missing metadata and reports the repair consistently', async () => {
    await publish();
    const s = await open();
    await s.ready();
    await fs.unlink(pointer);
    expect(await s.tool('get_memory')).toMatchObject({ status: 'success' });
    expect(s.stderr()).not.toContain('Indexing (');
    expect(await s.status()).toMatchObject({
      status: 'indexing',
      project: { indexStatus: 'indexing' }
    });
    await s.ready();
    expect(await s.tool('get_memory')).toMatchObject({
      status: 'success',
      project: { indexStatus: 'ready' }
    });
    expect(await s.patterns()).toMatchObject({ status: 'success', index: served });
  });

  it('extracts Git memories after the first memory-only request for an explicit project', async () => {
    const subject = 'fix: preserve the local catalog convention';
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture',
        'commit',
        '--allow-empty',
        '-qm',
        subject
      ],
      { cwd: root }
    );
    const { connected } = await connect([], env, [], ['--no-embeddings']);
    const memory = () => call(connected, 'get_memory', { project: root });
    await memory();
    await expect.poll(async () => JSON.stringify(await memory()), poll).toContain(subject);
  });

  it('extracts Git memories when status starts the pending refresh', async () => {
    const subject = 'fix: preserve the local catalog convention';
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture',
        'commit',
        '--allow-empty',
        '-qm',
        subject
      ],
      { cwd: root }
    );
    await publish();
    const s = await open();
    await s.ready();
    await edit(3);
    await s.wait('Delivered change catalog.ts');
    expect(await s.status()).toMatchObject({
      status: 'indexing',
      project: { indexStatus: 'indexing' }
    });
    await s.ready();
    await expect
      .poll(async () => JSON.stringify(await s.tool('get_memory')), poll)
      .toContain(subject);
  });

  it('checks a delayed notification against the replacement before starting another writer', async () => {
    await publish();
    env.CODEBASE_CONTEXT_DEBOUNCE_MS = '60000';
    env.WAIT_FOR_CHANGE = '1';
    const s = await open();
    await s.ready();
    await publish();
    await edit(2);
    expect(await s.patterns()).toMatchObject({ status: 'indexing' });
    await s.wait('Delivered change catalog.ts');
    await s.ready();
    expect(s.stderr().match(/Indexing \(incremental\)/g)).toHaveLength(1);
    expect(
      JSON.stringify(
        await s.tool('search_codebase', {
          query: 'catalogLookup',
          mode: 'full',
          includeSnippets: true
        })
      )
    ).toContain('catalogLookup = 2');
  });
});
