import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import ignore, { type Ignore } from 'ignore';

const execFileAsync = promisify(execFile);

async function gitIgnoresCase(rootPath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['config', '--bool', '--get', 'core.ignorecase'],
      {
        cwd: rootPath
      }
    );
    return stdout.trim() === 'true';
  } catch {
    // Git defaults to case-sensitive matching when unset or unavailable.
    return false;
  }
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
  let ignoreCase: Promise<boolean> | undefined;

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
          ignoreCase ??= gitIgnoresCase(rootPath);
          const local = ignore.default({ ignoreCase: await ignoreCase });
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
