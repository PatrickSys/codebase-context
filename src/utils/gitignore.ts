import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ignore, { type Ignore } from 'ignore';

const execFileAsync = promisify(execFile);
const caseSettings = new Map<string, { version: string; value: Promise<boolean> }>();

interface LocalSettings {
  ignoreCase?: boolean;
  worktreeConfig?: boolean;
}

function localBoolean(value: string): boolean | undefined {
  if (/^(?:false|no|off|0)?$/i.test(value)) return false;
  if (/^(?:true|yes|on|1)$/i.test(value)) return true;
  return undefined;
}

async function readLocalConfig(file: string, settings: LocalSettings, depth = 0): Promise<void> {
  // Match Git's include depth limit, including for circular includes.
  if (depth > 10) throw new Error('Too many nested Git config includes');
  const contents = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  let section = '';
  for (const raw of contents.split(/\r?\n/)) {
    let line = raw.trim();
    if (line.startsWith('[')) {
      const end = line.indexOf(']');
      if (end === -1) {
        section = '';
        continue;
      }
      section = line.slice(1, end).toLowerCase();
      line = line.slice(end + 1).trimStart();
    }
    const setting = /^([\w-]+)(?:\s*=\s*("[^"]*"|[^;#]*))?\s*(?:[;#].*)?$/.exec(line);
    if (!setting) continue;
    const key = setting[1].toLowerCase();
    // Bare booleans are true. An explicit empty value is false.
    const value = setting[2]?.trim().replace(/^"(.*)"$/, '$1') ?? 'true';
    if (section === 'include' && key === 'path') {
      // Read includes in place so later settings can override them.
      const includePath = value.startsWith('~/')
        ? path.join(process.env.HOME || homedir(), value.slice(2))
        : path.resolve(path.dirname(file), value);
      await readLocalConfig(includePath, settings, depth + 1);
    } else if (section === 'core' && key === 'ignorecase') {
      settings.ignoreCase = localBoolean(value);
    } else if (section === 'extensions' && key === 'worktreeconfig') {
      settings.worktreeConfig = localBoolean(value);
    }
  }
}

async function gitIgnoresCase(
  root: string,
  config: string,
  worktreeConfig: string,
  inRepository: boolean
): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['config', '--bool', '--get', 'core.ignorecase'],
      {
        cwd: root
      }
    );
    return stdout.trim() !== 'false';
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'number') {
      // Git treats an unset core.ignorecase as false. Keep the existing
      // fallback for an ordinary directory with no repository.
      return error.code !== 1 || !inRepository;
    }
    // Without Git, use only explicit local values. Unknown keeps ignore's case folding.
    const settings: LocalSettings = {};
    try {
      await readLocalConfig(config, settings);
      if (settings.worktreeConfig) await readLocalConfig(worktreeConfig, settings);
      return settings.ignoreCase !== false;
    } catch {
      return true;
    }
  }
}

async function configVersion(file: string): Promise<string> {
  const stat = await fs.stat(file, { bigint: true }).catch(() => undefined);
  return stat ? `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}` : '';
}

async function hasIncludes(file: string): Promise<boolean> {
  const contents = await fs.readFile(file, 'utf8').catch(() => '');
  return /^\s*\[include(?:if\b|\])/im.test(contents);
}

async function projectIgnoreCase(
  root: string,
  gitFile: boolean,
  inRepository: boolean
): Promise<boolean> {
  let gitDir = path.join(root, '.git');
  let common = '';
  if (gitFile) {
    // Submodules and linked worktrees point at their Git directory.
    const pointer = await fs.readFile(gitDir, 'utf8').catch(() => '');
    const target = /^gitdir: (.+)/.exec(pointer)?.[1];
    if (!target) return true;
    gitDir = path.resolve(root, target);
    common = await fs.readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => '');
  }

  const config = path.resolve(gitDir, common.trim(), 'config');
  const worktreeConfig = path.join(gitDir, 'config.worktree');
  const settings: LocalSettings = {};
  // Only an explicit repository value can supersede global configuration.
  // Includes and command-line overrides can change its effective precedence.
  if (
    !process.env.GIT_CONFIG &&
    !process.env.GIT_CONFIG_COUNT &&
    !process.env.GIT_CONFIG_PARAMETERS &&
    !(await hasIncludes(config)) &&
    !(await hasIncludes(worktreeConfig))
  ) {
    await readLocalConfig(config, settings).catch(() => undefined);
    if (settings.ignoreCase !== undefined) {
      const version = `${config}:${await configVersion(config)}:${await configVersion(worktreeConfig)}`;
      const cached = caseSettings.get(root);
      if (cached?.version === version) return cached.value;
      const value = gitIgnoresCase(root, config, worktreeConfig, inRepository);
      caseSettings.set(root, { version, value });
      return value;
    }
  }
  return gitIgnoresCase(root, config, worktreeConfig, inRepository);
}

function scopePatterns(contents: string, directory: string): string[] {
  // The directory is a literal path even when it contains glob metacharacters.
  const prefix = directory.replace(
    /[\\*?\[\]]/g,
    (char) => `[\\x${char.charCodeAt(0).toString(16)}]`
  );
  const patterns: string[] = [];
  for (const line of contents.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    const pattern = negated ? line.slice(1) : line;
    const trimmed = pattern.trimEnd();
    if (!trimmed || trimmed === '/') continue;

    // A final slash marks a directory, while other slashes anchor the rule.
    const anchored = trimmed.startsWith('/') || trimmed.replace(/\/$/, '').includes('/');
    const base = anchored ? `/${prefix}/` : `/${prefix}/**/`;
    const relative = pattern.replace(/^\//, '');
    // A directory-only globstar must match at least one directory below its base.
    const scoped = `${base}${relative}`.replace(/\/\*\*\/(\s*)$/, '/**/*/$1');
    patterns.push(`${negated ? '!' : ''}${scoped}`);
  }
  return patterns;
}

/** Load the .gitignore rules that apply to each directory once per scan. */
export function createGitignoreMatcher(
  rootPath: string
): (relativeFile: string) => Promise<boolean> {
  const matchers = new Map<string, Ignore | null>();
  const settings = new Map<string, boolean>();

  // The repository can start above the selected tree. Walk absolute paths for
  // config discovery only, keeping ignore rules scoped to the selection.
  async function caseFor(directory: string): Promise<boolean> {
    const cached = settings.get(directory);
    if (cached !== undefined) return cached;
    const marker = await fs.lstat(path.join(directory, '.git')).catch(() => undefined);
    const parent = path.dirname(directory);
    const value =
      !marker && directory !== parent
        ? await caseFor(parent)
        : await projectIgnoreCase(
            marker ? directory : rootPath,
            marker?.isFile() ?? false,
            !!marker
          );
    settings.set(directory, value);
    return value;
  }

  async function matcherFor(directory: string): Promise<Ignore | null> {
    const cached = matchers.get(directory);
    if (cached !== undefined) return cached;

    const isRoot = directory === '.';
    const inherited = isRoot ? null : await matcherFor(path.posix.dirname(directory));
    let matcher = inherited;

    // Excluded directories cannot re-include their contents through their own rules.
    if (isRoot || !inherited?.ignores(`${directory}/`)) {
      try {
        const ignoreFile = path.join(rootPath, directory, '.gitignore');
        if ((await fs.lstat(ignoreFile)).isFile()) {
          const contents = await fs.readFile(ignoreFile, 'utf8');
          const ignoreCase = await caseFor(path.resolve(rootPath, directory));
          const local = ignore.default({ ignoreCase });
          if (inherited) local.add(inherited);
          matcher = local.add(isRoot ? contents : scopePatterns(contents, directory));
        }
      } catch {
        // Missing or unreadable ignore files leave inherited rules in effect.
      }
    }

    matchers.set(directory, matcher);
    return matcher;
  }

  return async (relativeFile) => {
    const file = relativeFile.replaceAll(path.sep, '/');
    const matcher = await matcherFor(path.posix.dirname(file));
    return matcher?.ignores(file) ?? false;
  };
}
