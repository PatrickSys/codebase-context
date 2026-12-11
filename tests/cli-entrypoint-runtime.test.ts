import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { INDEX_FORMAT_VERSION, KEYWORD_INDEX_FILENAME } from '../src/constants/codebase-context.js';
import { IndexMetaSchema, validateKeywordIndexArtifact } from '../src/core/index-meta.js';
import { resolveIndexArtifact } from '../src/core/index-generation.js';
import type { PatternResponse } from '../src/tools/types.js';

const root = resolve(import.meta.dirname, '..');
const entrypoint = resolve(root, 'src', 'index.ts');

type MapJson = {
  project?: string;
  architecture?: object;
  activePatterns?: unknown[];
};

describe('CLI entrypoint runtime', () => {
  it('runs relationships through the executable CLI route without starting MCP', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'cbc-cli-relationships-'));
    try {
      const help = runCli(['relationships', '--help'], projectRoot);
      expect(help.status, help.stderr).toBe(0);
      expect(help.stdout).toContain('relationships --file <path>');
      const result = runCli(['relationships', '--file', 'missing.ts', '--json'], projectRoot);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        status: 'not_indexed_or_outside_root',
        file: 'missing.ts'
      });
      expect(await readdir(projectRoot)).toEqual([]);
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  }, 120_000);

  function runCli(args: string[], projectRoot = root, configPath?: string) {
    return spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), entrypoint, ...args],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          CODEBASE_ROOT: projectRoot,
          ...(configPath ? { CODEBASE_CONTEXT_CONFIG_PATH: configPath } : {})
        },
        encoding: 'utf8',
        // A pattern snippet can include the long comment from the oversized fixture.
        maxBuffer: 4 * 1024 * 1024,
        timeout: 120_000
      }
    );
  }

  it.each([
    { label: 'indexes with a configured 2 MiB limit', maxFileSize: 2 * 1024 * 1024 },
    { label: 'skips with the default 1 MiB limit', maxFileSize: undefined }
  ])(
    'reindex $label for the oversized FastAPI example',
    async ({ maxFileSize }) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'cbc-cli-large-python-'));
      const projectRoot = join(tempDir, 'project');
      const configPath = join(tempDir, 'config.json');
      const source = [
        'from fastapi import Depends',
        `# ${'a'.repeat(1024 * 1024)}`,
        'def route(db=Depends(get_db)):',
        '    return db'
      ].join('\n');

      try {
        expect(Buffer.byteLength(source, 'utf8')).toBe(1_048_651);
        await mkdir(projectRoot);
        await writeFile(join(projectRoot, 'routes.py'), source);
        await writeFile(join(projectRoot, 'keep.py'), 'keep = 1\n');
        const parsing = maxFileSize === undefined ? undefined : { maxFileSize };
        await writeFile(configPath, JSON.stringify({ projects: [{ root: projectRoot, parsing }] }));

        const indexed = runCli(['reindex', '--no-embeddings', '--json'], projectRoot, configPath);
        expect(indexed.status, indexed.stderr).toBe(0);

        const patterns = runCli(
          ['patterns', '--category', 'di', '--json'],
          projectRoot,
          configPath
        );
        expect(patterns.error).toBeUndefined();
        expect(patterns.status, patterns.stderr).toBe(0);
        const output = JSON.parse(patterns.stdout) as PatternResponse & { status: string };
        expect(output.status).toBe('success');
        if (maxFileSize === undefined) {
          expect(indexed.stderr).toContain('Skipping large file:');
          expect(output.patterns).toEqual({});
          expect(output.results).toBeUndefined();
        } else {
          expect(output.results).toEqual([
            { file: 'routes.py', category: 'dependencyInjection', pattern: 'FastAPI Depends()' }
          ]);
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    },
    120_000
  );

  it('follows a search result into verified relationships in JSON and text', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'cbc-cli-search-hop-'));
    const importer = 'session.ts';
    const target = 'clock.ts';
    try {
      await writeFile(join(projectRoot, target), 'export const now = () => Date.now();\n');
      await writeFile(
        join(projectRoot, importer),
        "import { now } from './clock';\nexport const sessionExpiry = () => now() + 60_000;\n"
      );

      const index = runCli(['reindex', '--no-embeddings', '--json'], projectRoot);
      expect(index.status, index.stderr).toBe(0);

      const search = runCli(['search', '--query', 'sessionExpiry', '--json'], projectRoot);
      expect(search.status, search.stderr).toBe(0);
      const payload = z
        .object({ nextHops: z.array(z.object({ cli: z.array(z.string()) })).min(1) })
        .parse(JSON.parse(search.stdout));
      const args = payload.nextHops[0].cli;
      expect(args).toEqual([
        'relationships',
        '--file',
        importer,
        '--direction',
        'outgoing',
        '--json'
      ]);

      const json = runCli(args, projectRoot);
      expect(json.status, json.stderr).toBe(0);
      expect(JSON.parse(json.stdout)).toMatchObject({
        status: 'success',
        file: importer,
        direction: 'outgoing',
        paths: [
          {
            nodes: [importer, target],
            edges: [
              {
                from: importer,
                to: target,
                kind: 'import',
                source: { line: 1, specifier: './clock' }
              }
            ]
          }
        ]
      });

      const text = runCli(
        args.filter((arg) => arg !== '--json'),
        projectRoot
      );
      expect(text.status, text.stderr).toBe(0);
      expect(text.stdout).toContain(`Relationships for ${importer} (outgoing)`);
      expect(text.stdout).toMatch(/session\.ts:1 (?:->|→) clock\.ts \(import '\.\/clock'\)/);
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it('dispatches map without loading MCP server runtime on the CLI path', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'cbc-cli-map-runtime-'));
    try {
      await writeFile(join(projectRoot, 'example.ts'), 'export const answer = 42;\n');
      const result = runCli(['map', '--json'], projectRoot);

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
      expect(result.stderr).not.toContain('@modelcontextprotocol/sdk/server/stdio.js');

      const parsed = JSON.parse(result.stdout) as MapJson;
      expect(typeof parsed.project).toBe('string');
      expect(parsed.architecture).toBeTruthy();
      expect(Array.isArray(parsed.activePatterns)).toBe(true);
      expect(parsed).toMatchObject({ graphStats: { files: 1 } });

      const metadataPath = join(projectRoot, '.codebase-context', 'index-meta.json');
      const metadataBytes = await readFile(metadataPath, 'utf8');
      const metadata = IndexMetaSchema.parse(JSON.parse(metadataBytes));
      expect(metadata.formatVersion).toBe(INDEX_FORMAT_VERSION);
      const keywordPath = await resolveIndexArtifact(projectRoot, KEYWORD_INDEX_FILENAME);
      expect(keywordPath).toBe(
        join(projectRoot, '.codebase-context', metadata.artifacts.keywordIndex.path)
      );
      const keyword = validateKeywordIndexArtifact(
        JSON.parse(await readFile(keywordPath, 'utf8')),
        metadata
      );
      expect(keyword.header.buildId).toBe(metadata.buildId);
      expect(keyword.chunks).toContainEqual(
        expect.objectContaining({
          relativePath: 'example.ts',
          content: expect.stringContaining('export const answer = 42;')
        })
      );

      const repeated = runCli(['map', '--json'], projectRoot);
      expect(repeated.status, repeated.stderr).toBe(0);
      expect(repeated.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
      expect(repeated.stderr).not.toContain('@modelcontextprotocol/sdk/server/stdio.js');
      expect(JSON.parse(repeated.stdout)).toEqual(parsed);
      expect(await readFile(metadataPath, 'utf8')).toBe(metadataBytes);
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it('dispatches status without loading MCP server runtime on the CLI path', () => {
    const result = runCli(['status', '--json']);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
    expect(result.stderr).not.toContain('@modelcontextprotocol/sdk/server/stdio.js');

    const parsed = JSON.parse(result.stdout) as {
      status?: string;
      rootPath?: string;
      hint?: string;
    };

    expect(typeof parsed.status).toBe('string');
    expect(parsed.rootPath).toBe(root);
    expect(parsed.hint).toContain('refresh_index');
    expect(parsed).not.toHaveProperty('loadedStatusModulePath');
  }, 120_000);

  it.each(['CLI', 'stdio'])(
    'warns and starts with malformed parsing.maxChunks over %s',
    async (route) => {
      const projectRoot = await mkdtemp(join(tmpdir(), 'cbc-malformed-max-chunks-'));
      const configPath = join(projectRoot, 'config.json');
      try {
        await writeFile(
          configPath,
          JSON.stringify({
            projects: [
              { root: projectRoot, skipEmbedding: true, parsing: { maxChunks: { toString: null } } }
            ]
          })
        );
        const warning = /Ignoring invalid project parsing\.maxChunks.*got object/;
        if (route === 'CLI') {
          const cli = runCli(['status', '--json'], projectRoot, configPath);
          expect(cli.status, cli.stderr).toBe(0);
          expect(cli.stderr).toMatch(warning);
          expect(JSON.parse(cli.stdout)).toMatchObject({ rootPath: projectRoot });
          return;
        }

        const transport = new StdioClientTransport({
          command: process.execPath,
          args: ['--import', import.meta.resolve('tsx'), entrypoint, projectRoot],
          cwd: projectRoot,
          env: {
            ...process.env,
            CODEBASE_ROOT: projectRoot,
            CODEBASE_CONTEXT_CONFIG_PATH: configPath
          },
          stderr: 'pipe'
        });
        const client = new Client({ name: 'malformed-config-test', version: '1.0.0' });
        let stderr = '';
        transport.stderr?.on('data', (data: Buffer) => {
          stderr += data.toString();
        });
        try {
          await client.connect(transport).catch((error: unknown) => {
            throw new Error(`Stdio initialization failed: ${stderr}`, { cause: error });
          });
          const toolResult = await client.callTool({ name: 'get_indexing_status' });
          const content = z
            .object({ content: z.array(z.object({ text: z.string() })) })
            .parse(toolResult).content;
          const status = JSON.parse(content[0].text);
          expect(status).toMatchObject({ rootPath: projectRoot });
          expect(status).not.toHaveProperty('loadedStatusModulePath');
          expect(stderr).toMatch(warning);
        } finally {
          await client.close();
        }
      } finally {
        await rm(projectRoot, { recursive: true, force: true });
      }
    },
    120_000
  );

  it('ranks indexed convention files by pattern and filters to the requested category', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'cbc-cli-pattern-examples-'));
    const directory = 'apps/web/src/app';
    const primary = `${directory}/core/session.service.ts`;
    const alternative = `${directory}/features/profile.service.ts`;
    const anotherPrimary = `${directory}/features/account.service.ts`;
    const state = 'apps/dashboard/src/features/session.state.tsx';
    try {
      await writeFile(
        join(projectRoot, 'package.json'),
        JSON.stringify({ dependencies: { '@angular/core': '^17.0.0', react: '^19.0.0' } })
      );
      await mkdir(join(projectRoot, directory, 'core'), { recursive: true });
      await mkdir(join(projectRoot, directory, 'features'), { recursive: true });
      await mkdir(join(projectRoot, 'apps/dashboard/src/features'), { recursive: true });
      for (const [file, name, injection] of [
        [primary, 'SessionService', 'private readonly http = inject(HttpClient);'],
        [anotherPrimary, 'AccountService', 'private readonly http = inject(HttpClient);'],
        [alternative, 'ProfileService', 'constructor(private http: HttpClient) {}']
      ]) {
        await writeFile(
          join(projectRoot, file),
          [
            "import { Injectable, inject } from '@angular/core';",
            "import { HttpClient } from '@angular/common/http';",
            "@Injectable({ providedIn: 'root' })",
            `export class ${name} { ${injection} }`
          ].join('\n')
        );
      }
      await writeFile(
        join(projectRoot, state),
        "import { createContext } from 'react';\nexport const SessionContext = createContext(null);\n"
      );

      const indexed = runCli(['reindex', '--no-embeddings', '--json'], projectRoot);
      expect(indexed.status, indexed.stderr).toBe(0);

      const di = runCli(['patterns', '--category', 'di', '--json'], projectRoot);
      expect(di.status, di.stderr).toBe(0);
      const diOutput = JSON.parse(di.stdout);
      expect(diOutput).toMatchObject({
        patterns: { dependencyInjection: { primary: { name: 'inject() function' } } },
        goldenFiles: []
      });
      expect(diOutput.results).toEqual([
        { file: primary, category: 'dependencyInjection', pattern: 'inject() function' },
        { file: alternative, category: 'dependencyInjection', pattern: 'Constructor injection' },
        { file: anotherPrimary, category: 'dependencyInjection', pattern: 'inject() function' }
      ]);

      const stateResult = runCli(['patterns', '--category', 'state', '--json'], projectRoot);
      expect(stateResult.status, stateResult.stderr).toBe(0);
      expect(JSON.parse(stateResult.stdout).results).toEqual([
        { file: state, category: 'stateManagement', pattern: 'React Context' }
      ]);

      const human = runCli(['patterns', '--category', 'di'], projectRoot);
      expect(human.status, human.stderr).toBe(0);
      expect(human.stdout).toContain(primary);
      expect(human.stdout).not.toContain(state);

      const testing = runCli(['patterns', '--category', 'testing', '--json'], projectRoot);
      expect(testing.status, testing.stderr).toBe(0);
      expect(JSON.parse(testing.stdout)).not.toHaveProperty('results');
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it('prints usage for help from a project containing a directory named help', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'cbc-cli-help-'));
    const helpDirectory = join(projectRoot, 'help');

    const env = { ...process.env };
    delete env.CODEBASE_ROOT;

    try {
      await mkdir(helpDirectory);

      const result = spawnSync(
        process.execPath,
        ['--import', import.meta.resolve('tsx'), entrypoint, 'help'],
        {
          cwd: projectRoot,
          env,
          encoding: 'utf8',
          timeout: 10_000
        }
      );

      expect({
        errorCode: result.error?.code,
        exitCode: result.status,
        helpText: result.stdout.includes('codebase-context <command> [options]'),
        commandsSection: result.stdout.includes('Commands:'),
        stderr: result.stderr,
        projectEntries: await readdir(projectRoot),
        helpEntries: await readdir(helpDirectory)
      }).toEqual({
        errorCode: undefined,
        exitCode: 0,
        helpText: true,
        commandsSection: true,
        stderr: '',
        projectEntries: ['help'],
        helpEntries: []
      });
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  }, 70_000);
  it('dispatches reindex when invoked through an npm-style symlink entrypoint', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'cbc-cli-reindex-entrypoint-'));
    const tempDirectory = join(tmpdir(), `cbc-cli-bin-${Date.now()}`);
    const linkedEntrypoint = join(tempDirectory, 'codebase-context');

    await writeFile(join(projectRoot, 'example.ts'), 'export const value = 1;\n');
    await mkdir(tempDirectory, { recursive: true });
    symlinkSync(entrypoint, linkedEntrypoint, 'file');

    try {
      const result = spawnSync(
        process.execPath,
        ['--import', import.meta.resolve('tsx'), linkedEntrypoint, 'reindex', '--no-embeddings'],
        {
          cwd: projectRoot,
          env: { ...process.env },
          encoding: 'utf8',
          timeout: 120_000
        }
      );

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain('Complete:');
      expect(result.stderr).not.toContain('@modelcontextprotocol/sdk/server/stdio.js');
    } finally {
      rmSync(tempDirectory, { recursive: true, force: true });
      await rm(projectRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it('dispatches CLI help when invoked through a symlink entrypoint', (context) => {
    const tempDirectory = mkdtempSync(join(tmpdir(), 'cbc-cli-entrypoint-'));
    const linkedEntrypoint = join(tempDirectory, 'codebase-context.ts');

    try {
      symlinkSync(entrypoint, linkedEntrypoint, 'file');
    } catch (error) {
      const code =
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        typeof error.code === 'string'
          ? error.code
          : undefined;
      rmSync(tempDirectory, { recursive: true, force: true });
      if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOSYS'].includes(code ?? '')) {
        context.skip();
        return;
      }
      throw error;
    }

    try {
      const result = spawnSync(process.execPath, ['--import', 'tsx', linkedEntrypoint, '--help'], {
        cwd: root,
        env: { ...process.env, CODEBASE_ROOT: root },
        encoding: 'utf8',
        timeout: 120_000
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('codebase-context <command> [options]');
      expect(result.stdout).toContain('init [--client <name>]');
      expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
    } finally {
      rmSync(tempDirectory, { recursive: true, force: true });
    }
  }, 120_000);

  it('does not run the server or CLI when imported by an unrelated index.js wrapper', () => {
    const tempDirectory = mkdtempSync(join(tmpdir(), 'cbc-cli-import-'));
    const wrapper = join(tempDirectory, 'index.js');
    const importUrl = pathToFileURL(entrypoint).href;
    writeFileSync(
      wrapper,
      `process.argv[2] = '--help'; import(${JSON.stringify(importUrl)}).then(() => console.log('IMPORT_COMPLETE'), (error) => { console.error(error); process.exitCode = 1; });`,
      'utf8'
    );

    try {
      const result = spawnSync(process.execPath, ['--import', 'tsx', wrapper], {
        cwd: root,
        env: { ...process.env, CODEBASE_ROOT: root },
        encoding: 'utf8',
        timeout: 120_000
      });

      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe('IMPORT_COMPLETE');
      expect(result.stderr).toBe('');
    } finally {
      rmSync(tempDirectory, { recursive: true, force: true });
    }
  }, 120_000);
});
