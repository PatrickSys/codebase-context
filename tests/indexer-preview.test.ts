import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { renameSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodebaseIndexer, selectFilesForIndex } from '../src/core/indexer.js';
import { handleCliCommand } from '../src/cli.js';
import { resolveIndexArtifact } from '../src/core/index-generation.js';

describe('index preview enumeration', () => {
  let root: string;

  afterEach(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it.each(['reindex', 'map'])(
    'applies configured exclusions and analyzer hints to the actual CLI %s index',
    async (command) => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'cbc-cli-project-options-'));
      await fs.mkdir(path.join(root, 'src'));
      await fs.mkdir(path.join(root, 'private'));
      await fs.writeFile(path.join(root, 'src', 'keep.customcode'), 'export const keep = 1;');
      await fs.writeFile(path.join(root, 'private', 'secret.ts'), 'export const secret = 1;');
      const configPath = path.join(root, 'server-config.json');
      await fs.writeFile(
        configPath,
        JSON.stringify({
          projects: [
            {
              root,
              excludePatterns: ['**/private/**'],
              analyzerHints: { analyzer: 'generic', extensions: ['.customcode'] }
            }
          ]
        })
      );
      const previousConfig = process.env.CODEBASE_CONTEXT_CONFIG_PATH;
      const previousRoot = process.env.CODEBASE_ROOT;
      const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      process.env.CODEBASE_CONTEXT_CONFIG_PATH = configPath;
      process.env.CODEBASE_ROOT = root;
      try {
        await handleCliCommand(
          command === 'reindex' ? ['reindex', '--no-embeddings'] : ['map', '--json']
        );
        const artifact: { chunks: Array<{ relativePath: string }> } = JSON.parse(
          await fs.readFile(await resolveIndexArtifact(root, 'index.json'), 'utf8')
        );
        const paths = artifact.chunks.map((chunk) => chunk.relativePath);
        expect({
          privateIncluded: paths.includes('private/secret.ts'),
          customIncluded: paths.includes('src/keep.customcode')
        }).toEqual({ privateIncluded: false, customIncluded: true });
      } finally {
        output.mockRestore();
        if (previousConfig === undefined) delete process.env.CODEBASE_CONTEXT_CONFIG_PATH;
        else process.env.CODEBASE_CONTEXT_CONFIG_PATH = previousConfig;
        if (previousRoot === undefined) delete process.env.CODEBASE_ROOT;
        else process.env.CODEBASE_ROOT = previousRoot;
      }
    }
  );

  it('reports only files the indexer will select and explains observed skips', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-'));
    await fs.mkdir(path.join(root, 'packages', 'api'), { recursive: true });
    await fs.mkdir(path.join(root, 'packages', 'web', 'dist'), { recursive: true });
    await fs.writeFile(path.join(root, '.gitignore'), 'ignored.ts\n');
    await fs.writeFile(path.join(root, 'packages', 'api', 'keep.ts'), 'export const keep = 1;\n');
    await fs.writeFile(path.join(root, 'ignored.ts'), 'export const ignored = 1;\n');
    await fs.writeFile(path.join(root, 'large.ts'), `export const large = '${'x'.repeat(80)}';\n`);
    await fs.writeFile(
      path.join(root, 'packages', 'web', 'dist', 'bundle.ts'),
      'export const bundle = 1;\n'
    );
    await fs.writeFile(path.join(root, 'notes.txt'), 'not a supported source file');

    const preview = await new CodebaseIndexer({
      rootPath: root,
      config: { skipEmbedding: true, parsing: { maxFileSize: 48 } }
    }).previewFiles();

    expect(preview.rootPath).toBe(root);
    expect(preview.eligibleFiles).toEqual(['packages/api/keep.ts']);
    expect(preview.skippedFiles).toEqual([
      { path: 'ignored.ts', reason: 'ignored by .gitignore' },
      { path: 'large.ts', reason: 'exceeds configured maximum file size' }
    ]);
    expect(preview.excludedPatterns).toContain('**/dist/**');
    expect(preview.excludedPatterns.some((pattern) => pattern.includes('dist/bundle.ts'))).toBe(
      false
    );
    await expect(fs.access(path.join(root, '.codebase-context'))).rejects.toMatchObject({
      code: 'ENOENT'
    });
  });

  it('honors project config exclusions in the Codex init preview', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-config-'));
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'private'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'keep.ts'), 'export const keep = 1;\n');
    await fs.writeFile(path.join(root, 'private', 'secret.ts'), 'export const secret = 1;\n');
    const configPath = path.join(root, 'server-config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({ projects: [{ root, excludePatterns: ['**/private/**'] }] })
    );
    const previousConfigPath = process.env.CODEBASE_CONTEXT_CONFIG_PATH;
    process.env.CODEBASE_CONTEXT_CONFIG_PATH = configPath;
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await handleCliCommand(['init', '--client', 'codex', '--root', root, '--preview']);
      const rendered = output.mock.calls.flat().join('\n');
      expect(rendered).toContain('src/keep.ts');
      expect(rendered).not.toContain('private/secret.ts');
      expect(rendered).toContain('**/private/**');
    } finally {
      output.mockRestore();
      if (previousConfigPath === undefined) delete process.env.CODEBASE_CONTEXT_CONFIG_PATH;
      else process.env.CODEBASE_CONTEXT_CONFIG_PATH = previousConfigPath;
    }
  });

  it('reports overflow with a count and bounded examples, without materializing an overflow list', () => {
    const files = Array.from({ length: 10025 }, (_, index) => `file-${index}.ts`);

    const selection = selectFilesForIndex(files);

    expect(selection.selected).toHaveLength(10000);
    expect(selection.overLimitCount).toBe(25);
    expect(selection.overLimitSamples).toHaveLength(20);
    expect(selection.overLimitSamples[0]).toBe('file-10000.ts');
  });

  it('rechecks gitignore after preview instead of indexing a stale selection', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-stale-'));
    await fs.writeFile(path.join(root, 'keep.ts'), 'export const keep = 1;\n');
    await fs.writeFile(path.join(root, 'stale.ts'), 'export const stale = 1;\n');
    const indexer = new CodebaseIndexer({
      rootPath: root,
      config: { skipEmbedding: true }
    });

    const preview = await indexer.previewFiles();
    expect(preview.eligibleFiles).toContain('stale.ts');
    await fs.writeFile(path.join(root, '.gitignore'), 'stale.ts\n');

    const stats = await indexer.index();

    expect(stats.totalFiles).toBe(1);
  });

  it('follows the project core.ignorecase for root and nested gitignore rules on each scan', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-case-'));
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    await fs.mkdir(path.join(root, 'build'));
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(path.join(root, '.gitignore'), 'Build/\n');
    await fs.writeFile(path.join(root, 'src/.gitignore'), 'Generated.ts\nexact.ts\n');
    for (const file of ['build/main.ts', 'src/generated.ts', 'src/exact.ts']) {
      await fs.writeFile(path.join(root, file), 'export const value = 1;\n');
    }

    // Isolate .gitignore from the default exclusion of build directories.
    const indexer = new CodebaseIndexer({ rootPath: root, config: { exclude: [] } });
    execFileSync('git', ['config', 'core.ignorecase', 'false'], { cwd: root });
    expect((await indexer.previewFiles()).eligibleFiles).toEqual([
      'build/main.ts',
      'src/generated.ts'
    ]);

    execFileSync('git', ['config', 'core.ignorecase', 'true'], { cwd: root });
    expect((await indexer.previewFiles()).eligibleFiles).toEqual([]);
  });

  it('refreshes the parent repository case setting when previewing a subdirectory', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-subdirectory-'));
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    const src = path.join(root, 'src');
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, '.gitignore'), 'Generated.ts\n');
    await fs.writeFile(path.join(src, 'generated.ts'), 'export const value = 1;');
    const indexer = new CodebaseIndexer({ rootPath: src });

    execFileSync('git', ['config', 'core.ignorecase', 'false'], { cwd: root });
    expect((await indexer.previewFiles()).eligibleFiles).toEqual(['generated.ts']);

    execFileSync('git', ['config', 'core.ignorecase', 'true'], { cwd: root });
    const preview = await indexer.previewFiles();
    expect(preview.eligibleFiles).toEqual([]);
    expect(preview.skippedFiles).toContainEqual({
      path: 'generated.ts',
      reason: 'ignored by .gitignore'
    });
  });

  it('refreshes core.ignorecase when only an included Git config changes', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-include-'));
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    await fs.writeFile(path.join(root, '.git/config'), '[include]\npath=case.inc\n');
    const included = path.join(root, '.git/case.inc');
    await fs.writeFile(included, '[core]\nignorecase=false\n');
    await fs.writeFile(path.join(root, '.gitignore'), 'Generated.ts\n');
    await fs.writeFile(path.join(root, 'generated.ts'), 'export const value = 1;');
    const indexer = new CodebaseIndexer({ rootPath: root });
    expect((await indexer.previewFiles()).eligibleFiles).toEqual(['generated.ts']);

    await fs.writeFile(included, '[core]\nignorecase=true\n');
    expect((await indexer.previewFiles()).eligibleFiles).toEqual([]);
  });

  it.each([
    { setting: 'true', eligible: [] },
    { setting: 'false', eligible: ['generated.ts'] },
    { setting: 'included true after false', eligible: [] },
    { setting: 'home include after relative include', eligible: [] },
    { setting: 'true on section header after included false', eligible: [] },
    { setting: 'nested included false after true', eligible: ['generated.ts'] },
    { setting: 'false after included true', eligible: ['generated.ts'] },
    { setting: 'include cycle', eligible: [] },
    { setting: 'unset', eligible: [] },
    { setting: 'worktree override', eligible: [] },
    { setting: 'unreadable', eligible: [] }
  ])('handles core.ignorecase=$setting when Git cannot launch', async ({ setting, eligible }) => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-no-git-'));
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    const config = path.join(root, '.git', 'config');
    const fixtureHome = path.join(root, '.git', 'home');
    if (setting === 'unreadable') {
      await fs.unlink(config);
      await fs.mkdir(config);
    } else if (setting === 'unset') {
      await fs.writeFile(config, '[core]\n');
    } else if (setting === 'included true after false') {
      await fs.writeFile(config, '[core]\nignorecase=false\n[include]\npath=case.inc\n');
      await fs.writeFile(path.join(root, '.git/case.inc'), '[core]\nignorecase=true\n');
    } else if (setting === 'home include after relative include') {
      await fs.writeFile(config, '[include]\npath=case.inc\npath=~/override.inc\n');
      await fs.writeFile(path.join(root, '.git/case.inc'), '[core]\nignorecase=false\n');
      await fs.mkdir(fixtureHome);
      await fs.writeFile(path.join(fixtureHome, 'override.inc'), '[core]\nignorecase=true\n');
    } else if (setting === 'true on section header after included false') {
      await fs.writeFile(config, '[include]\npath=case.inc\n[core] ignorecase=true\n');
      await fs.writeFile(path.join(root, '.git/case.inc'), '[core]\nignorecase=false\n');
    } else if (setting === 'nested included false after true') {
      await fs.writeFile(config, '[core]\nignorecase=true\n[include]\npath=rules/case.inc\n');
      await fs.mkdir(path.join(root, '.git/rules'));
      await fs.writeFile(path.join(root, '.git/rules/case.inc'), '[include]\npath="Case#2.inc"\n');
      await fs.writeFile(path.join(root, '.git/rules/Case#2.inc'), '[core]\nignorecase=false\n');
    } else if (setting === 'false after included true') {
      await fs.writeFile(config, '[include]\npath=case.inc\n[core]\nignorecase=false\n');
      await fs.writeFile(path.join(root, '.git/case.inc'), '[core]\nignorecase=true\n');
    } else if (setting === 'include cycle') {
      await fs.writeFile(config, '[core]\nignorecase=false\n[include]\npath=config\n');
    } else if (setting === 'worktree override') {
      execFileSync('git', ['config', 'core.ignorecase', 'false'], { cwd: root });
      execFileSync('git', ['config', 'extensions.worktreeConfig', 'true'], { cwd: root });
      execFileSync('git', ['config', '--worktree', 'core.ignorecase', 'true'], { cwd: root });
    } else {
      execFileSync('git', ['config', 'core.ignorecase', setting], { cwd: root });
    }
    await fs.writeFile(path.join(root, '.gitignore'), 'Generated.ts\n');
    await fs.writeFile(path.join(root, 'generated.ts'), 'export const value = 1;');

    // Inject a real ENOENT at launch, after setting up the repository with Git.
    vi.stubEnv('PATH', root);
    try {
      if (setting === 'home include after relative include') vi.stubEnv('HOME', fixtureHome);
      expect(() => execFileSync('git', ['--version'], { cwd: root })).toThrow(
        expect.objectContaining({ code: 'ENOENT' })
      );
      const preview = await new CodebaseIndexer({ rootPath: root }).previewFiles();
      expect(preview.eligibleFiles).toEqual(eligible);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('folds case when Git cannot determine core.ignorecase', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-unknown-case-'));
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    execFileSync('git', ['config', 'core.ignorecase', 'invalid'], { cwd: root });
    await fs.writeFile(path.join(root, '.gitignore'), 'Generated.ts\n');
    await fs.writeFile(path.join(root, 'generated.ts'), 'export const value = 1;');

    expect((await new CodebaseIndexer({ rootPath: root }).previewFiles()).eligibleFiles).toEqual(
      []
    );
  });

  it('uses the initialized submodule case setting for its own gitignore', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-submodule-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
    git('init', '--quiet');
    git('config', 'core.ignorecase', 'false');
    git(
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=',
      'commit',
      '--allow-empty',
      '-qm',
      'fixture'
    );
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', './', 'lib');
    git('-C', 'lib', 'config', 'core.ignorecase', 'true');
    await fs.writeFile(path.join(root, '.gitignore'), 'Parent.ts\n');
    await fs.writeFile(path.join(root, 'lib/.gitignore'), 'Generated.ts\n');
    await fs.writeFile(path.join(root, 'lib/generated.ts'), 'export const value = 1;');
    await fs.writeFile(path.join(root, 'lib/parent.ts'), 'export const value = 1;');

    const preview = await new CodebaseIndexer({ rootPath: root }).previewFiles();
    expect(preview.eligibleFiles).toEqual(['lib/parent.ts']);
    expect(preview.skippedFiles).toContainEqual({
      path: 'lib/generated.ts',
      reason: 'ignored by .gitignore'
    });
  });

  it('applies package gitignore rules to preview and the installed index', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-nested-ignore-'));
    const expected = [
      'packages/api[beta]/src/generated.ts',
      'packages/web/generated.ts',
      'packages/web/src/local.ts'
    ];
    const ignored = ['packages/api[beta]/generated.ts', 'packages/api[beta]/src/local.ts'];
    const sources = [...expected, ...ignored].sort();
    for (const file of sources) {
      const filePath = path.join(root, file);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, 'export const value = 1;\n');
    }
    await fs.writeFile(
      path.join(root, 'packages/api[beta]/.gitignore'),
      '/generated.ts\nlocal.ts\n'
    );

    const indexer = new CodebaseIndexer({ rootPath: root, config: { skipEmbedding: true } });
    const preview = await indexer.previewFiles();
    await indexer.index();
    const artifact: { chunks: Array<{ relativePath: string }> } = JSON.parse(
      await fs.readFile(await resolveIndexArtifact(root, 'index.json'), 'utf8')
    );

    expect({
      preview: preview.eligibleFiles,
      indexed: [...new Set(artifact.chunks.map((chunk) => chunk.relativePath))].sort(),
      skipped: preview.skippedFiles
    }).toEqual({
      preview: expected,
      indexed: expected,
      skipped: ignored.map((path) => ({ path, reason: 'ignored by .gitignore' }))
    });

    const withoutIgnore = await new CodebaseIndexer({
      rootPath: root,
      config: { skipEmbedding: true, respectGitignore: false }
    }).previewFiles();
    expect(withoutIgnore.eligibleFiles).toEqual(sources);
  });

  it('honors nested negations without reopening an excluded parent directory', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-ignore-precedence-'));
    const files = {
      '.gitignore': '*.generated.ts\n**/blocked/\n**/restored/\n',
      'packages/api/.gitignore':
        '\uFEFF# Package overrides\r\n!keep.generated.ts\r\n!restored/\r\n',
      'packages/api/blocked/.gitignore': '!keep.generated.ts\n',
      'packages/api/blocked/keep.generated.ts': 'export const blocked = 1;\n',
      'packages/api/drop.generated.ts': 'export const drop = 1;\n',
      'packages/api/keep.generated.ts': 'export const keep = 1;\n',
      'packages/api/restored/keep.generated.ts': 'export const restored = 1;\n',
      'packages/docs/.gitignore': '**/\n',
      'packages/docs/nested/drop.ts': 'export const nested = 1;\n',
      'packages/docs/top.ts': 'export const top = 1;\n',
      'packages/web/keep.generated.ts': 'export const outside = 1;\n'
    };
    for (const [file, contents] of Object.entries(files)) {
      const filePath = path.join(root, file);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, contents);
    }

    const preview = await new CodebaseIndexer({
      rootPath: root,
      config: { skipEmbedding: true }
    }).previewFiles();
    expect(preview.eligibleFiles).toEqual([
      'packages/api/keep.generated.ts',
      'packages/api/restored/keep.generated.ts',
      'packages/docs/top.ts'
    ]);
  });

  it('does not enumerate source symlinks whose canonical target is outside the root', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-symlink-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-outside-'));
    try {
      const outsideFile = path.join(outsideRoot, 'outside.ts');
      const linkPath = path.join(root, 'linked.ts');
      await fs.writeFile(outsideFile, 'export const outside = true;\n');
      try {
        await fs.symlink(outsideFile, linkPath, 'file');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
          throw new Error(
            `Symlink containment oracle could not run: Windows denied symlink creation (${code}).`
          );
        }
        throw error;
      }

      const preview = await new CodebaseIndexer({ rootPath: root }).previewFiles();

      expect(preview.eligibleFiles).not.toContain('linked.ts');
      expect(preview.skippedFiles).toContainEqual({
        path: 'linked.ts',
        reason: 'source resolves outside selected root'
      });
    } finally {
      await fs.rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it('does not let an in-root alias bypass a configured exclusion', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-inroot-alias-'));
    const privateDir = path.join(root, 'private');
    await fs.mkdir(privateDir, { recursive: true });
    const canonicalFile = path.join(privateDir, 'secret.ts');
    const aliasPath = path.join(root, 'alias.ts');
    await fs.writeFile(canonicalFile, 'export const secret = true;\n');
    try {
      await fs.symlink(canonicalFile, aliasPath, 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        throw new Error(
          `In-root alias oracle could not run: Windows denied symlink creation (${code}).`
        );
      }
      throw error;
    }

    const preview = await new CodebaseIndexer({
      rootPath: root,
      config: { exclude: ['**/private/**'] }
    }).previewFiles();

    expect(preview.eligibleFiles).not.toContain('alias.ts');
    expect(preview.eligibleFiles).not.toContain('private/secret.ts');
    expect(preview.skippedFiles).toContainEqual({
      path: 'alias.ts',
      reason: 'source alias is not indexed; use its canonical path'
    });
  });

  it('counts one canonical source when multiple in-root aliases point to it', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-preview-aliases-'));
    const canonicalFile = path.join(root, 'real.ts');
    await fs.writeFile(canonicalFile, 'export const real = true;\n');
    for (const name of ['first.ts', 'second.ts']) {
      try {
        await fs.symlink(canonicalFile, path.join(root, name), 'file');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
          throw new Error(
            `Alias deduplication oracle could not run: Windows denied symlink creation (${code}).`
          );
        }
        throw error;
      }
    }

    const preview = await new CodebaseIndexer({ rootPath: root }).previewFiles();

    expect(preview.eligibleFiles).toEqual(['real.ts']);
    expect(preview.skippedFileCount).toBe(2);
    expect(preview.skippedFiles.map((file) => file.path).sort()).toEqual(['first.ts', 'second.ts']);
  });

  it('rechecks containment immediately before reading a source replaced by an outside symlink', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-read-symlink-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-read-outside-'));
    const sourcePath = path.join(root, 'source.ts');
    const replacementPath = path.join(root, 'replacement-link');
    try {
      const outsideFile = path.join(outsideRoot, 'outside.ts');
      await fs.writeFile(sourcePath, 'export const inside = true;\n');
      await fs.writeFile(outsideFile, 'export const outside = true;\n');
      try {
        await fs.symlink(outsideFile, replacementPath, 'file');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
          throw new Error(
            `Pre-read containment oracle could not run: Windows denied symlink creation (${code}).`
          );
        }
        throw error;
      }

      let replaced = false;
      const indexer = new CodebaseIndexer({
        rootPath: root,
        config: { skipEmbedding: true },
        onProgress: ({ phase }) => {
          if (phase !== 'analyzing' || replaced) return;
          unlinkSync(sourcePath);
          renameSync(replacementPath, sourcePath);
          replaced = true;
        }
      });

      const stats = await indexer.index();

      expect(replaced).toBe(true);
      expect(stats.indexedFiles).toBe(0);
      expect(
        stats.errors.some((error) => error.error.includes('Source resolves outside selected root'))
      ).toBe(true);
    } finally {
      await fs.rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it('rejects a source replaced before read by an alias to another in-root file', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-read-inroot-alias-'));
    const sourcePath = path.join(root, 'source.ts');
    const canonicalPath = path.join(root, 'canonical.ts');
    const replacementPath = path.join(root, 'replacement-link');
    await fs.writeFile(sourcePath, 'export const original = true;\n');
    await fs.writeFile(canonicalPath, 'export const canonical = true;\n');
    try {
      await fs.symlink(canonicalPath, replacementPath, 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        throw new Error(
          `In-root read-alias oracle could not run: Windows denied symlink creation (${code}).`
        );
      }
      throw error;
    }

    let replaced = false;
    const indexer = new CodebaseIndexer({
      rootPath: root,
      config: { skipEmbedding: true },
      onProgress: ({ phase }) => {
        if (phase !== 'analyzing' || replaced) return;
        unlinkSync(sourcePath);
        renameSync(replacementPath, sourcePath);
        replaced = true;
      }
    });

    const stats = await indexer.index();

    expect(replaced).toBe(true);
    expect(stats.indexedFiles).toBe(1);
    expect(stats.errors.some((error) => error.error.includes('Source alias is not indexed'))).toBe(
      true
    );
  });
});
