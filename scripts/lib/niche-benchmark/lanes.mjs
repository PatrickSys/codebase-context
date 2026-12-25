import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withManagedStdioClientSession } from '../managed-mcp-session.mjs';
import { packageManagerInvocation } from '../package-manager-invocation.mjs';
import {
  countUtf8Bytes,
  estimateTokens,
  normalizeRelativePath,
  scoreTaskResult
} from './scoring.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const aiderScript = path.join(__dirname, 'aider-repomap-query.py');
const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';

function runCommand(command, args, options = {}) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: options.timeoutMs ?? 300_000,
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    // Only package-manager shims on Windows need a shell; see
    // packageManagerInvocation().
    shell: options.shell === true
  });
  return {
    status: typeof result.status === 'number' ? result.status : 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    durationMs: Date.now() - started,
    error: result.error?.message ?? null
  };
}

/**
 * Turn an absolute file path into a repo-relative path, or null when the file is
 * not inside the checkout.
 *
 * `pathApi` defaults to node:path and is injectable so Windows semantics can be
 * tested on Linux CI. path.win32.relative compares case-insensitively, which is
 * the whole point: a result like e:\app\checkout\lib\plain.ts belongs to the
 * E:\app\Checkout checkout. A prefix test with startsWith() cannot express that,
 * and normalizing an absolute path instead (which strips the drive letter and
 * leaves app/checkout/lib/plain.ts) invents a relative path that then matches
 * expected-file patterns by accident.
 */
export function repoRelativeFile(resolvedRepo, resolvedFile, pathApi = path) {
  const rel = pathApi.relative(resolvedRepo, resolvedFile);
  if (!rel || pathApi.isAbsolute(rel)) return null;
  // '..' or '..\\x' means the file resolves outside the checkout; drop it rather
  // than normalize it into a fake relative path.
  if (rel === '..' || rel.startsWith(`..${pathApi.sep}`)) return null;
  return normalizeRelativePath(rel);
}

/**
 * Resolve a raw path reported by a lane (absolute or repo-relative) against the
 * checkout and return it repo-relative, or null when it escapes the checkout.
 */
export function normalizeRepoPath(raw, repoPath, pathApi = path) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const resolvedRepo = pathApi.resolve(repoPath);
  return repoRelativeFile(resolvedRepo, pathApi.resolve(resolvedRepo, raw.trim()), pathApi);
}

function addUniqueRepoFile(topFiles, raw, repoPath, pathApi = path) {
  const normalized = normalizeRepoPath(raw, repoPath, pathApi);
  if (!normalized) return;

  if (pathApi === path.win32) {
    const key = normalized.toLowerCase();
    if (topFiles.some((file) => file.toLowerCase() === key)) return;
  } else if (topFiles.includes(normalized)) {
    return;
  }

  topFiles.push(normalized);
}

export function extractSearchFilesFromJson(value, repoPath, pathApi = path) {
  const topFiles = [];
  if (!value || typeof value !== 'object') return topFiles;
  const results = Array.isArray(value.results) ? value.results : [];
  for (const entry of results) {
    // Dedupe here, before any caller slices the list to its rank cutoff, so a
    // repeated file can never occupy two of the top-3 slots.
    addUniqueRepoFile(topFiles, entry?.file ?? entry?.path ?? '', repoPath, pathApi);
  }
  return topFiles;
}

function codebaseContextCommand(projectRoot) {
  const distIndex = path.join(projectRoot, 'dist', 'index.js');
  if (existsSync(distIndex)) {
    return { command: process.execPath, args: [distIndex], shell: false };
  }
  // npm is npm.cmd on Windows and needs a shell, but the callers append task queries that
  // the shell would re-split. Require the build there instead of running a mangled query.
  if (process.platform === 'win32') {
    throw new Error(
      `${distIndex} is missing. Run \`pnpm run build\` (or drop --skip-build) before the codebase-context lane.`
    );
  }
  return { command: 'npm', args: ['exec', '--', 'codebase-context'], shell: false };
}

export function ensureRepoCheckout(repo, projectRoot) {
  const cloneRoot = path.join(projectRoot, 'benchmark-repos');
  const checkout = path.join(cloneRoot, repo.id);
  mkdirSync(cloneRoot, { recursive: true });
  // Pin line endings in the checkout's own config so a Windows machine with
  // core.autocrlf=true indexes the same bytes as a Linux one.
  let rewriteWorkingTree = false;
  if (!existsSync(path.join(checkout, '.git'))) {
    const clone = runCommand(
      'git',
      [
        'clone',
        '--filter=blob:none',
        '--no-checkout',
        '--config',
        'core.autocrlf=false',
        repo.repositoryUrl,
        checkout
      ],
      { timeoutMs: 600_000 }
    );
    if (clone.status !== 0) {
      throw new Error(`git clone failed for ${repo.id}: ${clone.stderr || clone.error}`);
    }
  } else {
    const current = runCommand('git', ['config', '--local', '--get', 'core.autocrlf'], {
      cwd: checkout
    });
    if (current.stdout.trim() !== 'false') {
      runCommand('git', ['config', '--local', 'core.autocrlf', 'false'], { cwd: checkout });
      rewriteWorkingTree = true;
    }
  }
  const fetch = runCommand(
    'git',
    ['fetch', '--depth', '1', 'origin', repo.repositoryRef],
    { cwd: checkout, timeoutMs: 600_000 }
  );
  if (fetch.status !== 0) {
    throw new Error(`git fetch failed for ${repo.id}: ${fetch.stderr || fetch.error}`);
  }
  // A fresh clone is blobless and was not checked out, so this first checkout downloads
  // every blob of the pinned tree; give it the same budget as the clone.
  const checkoutRun = runCommand('git', ['checkout', '--force', repo.repositoryRef], {
    cwd: checkout,
    timeoutMs: 600_000
  });
  if (checkoutRun.status !== 0) {
    throw new Error(`git checkout failed for ${repo.id}: ${checkoutRun.stderr || checkoutRun.error}`);
  }
  if (rewriteWorkingTree) {
    // Files written under the old line-ending setting look clean to git; rewrite them all.
    const rewrite = runCommand('git', ['checkout-index', '--all', '--force'], {
      cwd: checkout,
      timeoutMs: 600_000
    });
    if (rewrite.status !== 0) {
      throw new Error(`git checkout-index failed for ${repo.id}: ${rewrite.stderr || rewrite.error}`);
    }
  }
  return checkout;
}

export async function warmCodebaseContextIndex(repoPath, projectRoot) {
  const base = codebaseContextCommand(projectRoot);
  const env = {
    ...process.env,
    CODEBASE_ROOT: repoPath,
    CODEBASE_CONTEXT_ASCII: '1'
  };
  return runCommand(
    base.command,
    [...base.args, 'reindex', '--no-embeddings', '--json'],
    { env, timeoutMs: 900_000, shell: base.shell }
  );
}

export async function runCodebaseContextTask(task, repoPath, projectRoot, indexElapsedMs) {
  const base = codebaseContextCommand(projectRoot);
  const env = {
    ...process.env,
    CODEBASE_ROOT: repoPath,
    CODEBASE_CONTEXT_ASCII: '1'
  };
  const cc = task.codebaseContext;
  const args = [...base.args, cc.command];
  if (cc.command === 'search') {
    args.push('--query', task.query);
  }
  args.push(...cc.args);
  const started = Date.now();
  const result = runCommand(base.command, args, { env, timeoutMs: 180_000, shell: base.shell });
  const queryElapsedMs = Date.now() - started;
  let payload = `${result.stdout}\n${result.stderr}`.trim();
  let topFiles = [];
  if (result.status === 0) {
    try {
      const parsed = JSON.parse(result.stdout);
      payload = JSON.stringify(parsed);
      topFiles = extractSearchFilesFromJson(parsed, repoPath);
      if (topFiles.length === 0 && Array.isArray(parsed.patterns)) {
        for (const pattern of parsed.patterns) {
          // Pattern examples can be absolute too; the shared helper drops anything
          // outside the checkout instead of turning it into a fake relative hit.
          addUniqueRepoFile(
            topFiles,
            pattern?.bestExample ?? pattern?.example ?? '',
            repoPath
          );
        }
      }
    } catch {
      topFiles = [];
    }
  }
  const score = scoreTaskResult(task, { payload, topFiles });
  return {
    status: result.status === 0 ? 'completed' : 'tool_error',
    niche: task.niche,
    ...score,
    payloadBytes: countUtf8Bytes(payload),
    estimatedTokens: estimateTokens(countUtf8Bytes(payload)),
    queryElapsedMs,
    indexElapsedMs: indexElapsedMs ?? 0,
    topFiles
  };
}

function tokenizeQuery(query) {
  return query
    .toLowerCase()
    .split(/[^a-z0-9_+#./-]+/i)
    .map((token) => token.trim())
    .filter((token) => token.length > 2);
}

export function runRipgrepTask(task, repoPath, indexElapsedMs = 0) {
  const tokens = tokenizeQuery(task.query);
  const pattern = tokens.slice(0, 8).join('|') || task.query.slice(0, 80);
  const started = Date.now();
  const result = runCommand(
    process.env.RG_PATH || 'rg',
    ['--json', '-n', '--hidden', '--glob', '!.git/**', '--glob', '!node_modules/**', '--glob', '!dist/**', pattern, '.'],
    { cwd: repoPath, timeoutMs: 120_000 }
  );
  const queryElapsedMs = Date.now() - started;
  const topFiles = [];
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type !== 'match') continue;
    addUniqueRepoFile(topFiles, event.data?.path?.text ?? '', repoPath);
    if (topFiles.length >= 5) break;
  }
  const payload = result.stdout.slice(0, 20_000);
  const score = scoreTaskResult(task, { payload, topFiles });
  return {
    status: result.status === 0 || result.status === 1 ? 'completed' : 'tool_error',
    niche: task.niche,
    ...score,
    payloadBytes: countUtf8Bytes(payload),
    estimatedTokens: estimateTokens(countUtf8Bytes(payload)),
    queryElapsedMs,
    indexElapsedMs,
    topFiles
  };
}

export function parseJCodeMunchPayload(result, repoPath) {
  const textParts = Array.isArray(result?.content)
    ? result.content
        .map((item) => (typeof item?.text === 'string' ? item.text.trim() : ''))
        .filter(Boolean)
    : [];
  const payload = textParts.join('\n');
  let topFiles = [];
  try {
    const parsed = JSON.parse(payload);
    const results = Array.isArray(parsed.results) ? parsed.results : [];
    for (const entry of results) {
      addUniqueRepoFile(topFiles, entry.file ?? entry.path ?? '', repoPath);
    }
  } catch {
    // Rows are s,id,name,kind,file,... and repeated paths are shortened to @1, @2 with a legend.
    const legend = Object.fromEntries(
      [...payload.matchAll(/^(@\w+)=(.*)$/gm)].map((match) => [match[1], match[2].trim()])
    );
    for (const line of payload.split('\n')) {
      if (!line.startsWith('s,')) continue;
      const fileColumn = (line.split(',')[4] ?? '').replace(/^@\w+/, (key) => legend[key] ?? key);
      addUniqueRepoFile(topFiles, fileColumn, repoPath);
    }
  }
  return { payload, topFiles };
}

export async function warmJCodeMunchRepo(repoPath) {
  return withManagedStdioClientSession(
    {
      serverCommand: pythonCmd,
      serverArgs: ['-m', 'jcodemunch_mcp.server', 'serve', '--transport', 'stdio', '--log-level', 'ERROR'],
      serverEnv: { ...process.env, JCODEMUNCH_USE_AI_SUMMARIES: 'false' },
      cwd: repoPath,
      connectTimeoutMs: 30_000
    },
    async ({ client }) => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const started = Date.now();
      const indexResult = await client.callTool({
        name: 'index_folder',
        arguments: {
          path: path.resolve(repoPath),
          use_ai_summaries: false,
          incremental: true,
          follow_symlinks: false,
          extra_ignore_patterns: ['.codebase-context/**', 'node_modules/**']
        }
      });
      const { payload } = parseJCodeMunchPayload(indexResult, repoPath);
      let repoName = null;
      try {
        const parsed = JSON.parse(payload || '{}');
        repoName = typeof parsed.repo === 'string' ? parsed.repo : parsed.name ?? null;
      } catch {
        repoName = null;
      }
      return { repoName, indexElapsedMs: Date.now() - started };
    }
  );
}

export async function runJCodeMunchTask(task, repoPath, repoName, indexElapsedMs) {
  if (!repoName) {
    return {
      status: 'setup_failed',
      niche: task.niche,
      top3Hit: false,
      usefulnessScore: 0,
      queryElapsedMs: 0,
      indexElapsedMs,
      payloadBytes: 0,
      estimatedTokens: 0,
      topFiles: []
    };
  }
  return withManagedStdioClientSession(
    {
      serverCommand: pythonCmd,
      serverArgs: ['-m', 'jcodemunch_mcp.server', 'serve', '--transport', 'stdio', '--log-level', 'ERROR'],
      serverEnv: { ...process.env, JCODEMUNCH_USE_AI_SUMMARIES: 'false' },
      cwd: repoPath,
      connectTimeoutMs: 30_000
    },
    async ({ client }) => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const started = Date.now();
      const result = await client.callTool({
        name: 'search_symbols',
        arguments: {
          repo: repoName,
          query: task.query,
          max_results: 5,
          detail_level: 'compact',
          semantic: false
        }
      });
      const queryElapsedMs = Date.now() - started;
      const { payload, topFiles } = parseJCodeMunchPayload(result, repoPath);
      const score = scoreTaskResult(task, { payload, topFiles });
      return {
        status: 'completed',
        niche: task.niche,
        ...score,
        payloadBytes: countUtf8Bytes(payload),
        estimatedTokens: estimateTokens(countUtf8Bytes(payload)),
        queryElapsedMs,
        indexElapsedMs,
        topFiles
      };
    }
  );
}

export function warmAiderRepo(repoPath) {
  return runCommand(
    pythonCmd,
    [aiderScript, '--root', repoPath, '--warm-index', '--limit', '3'],
    { cwd: repoPath, timeoutMs: 900_000 }
  );
}

export function runAiderTask(task, repoPath, indexElapsedMs) {
  const result = runCommand(
    pythonCmd,
    [aiderScript, '--root', repoPath, '--query', task.query, '--limit', '5'],
    { cwd: repoPath, timeoutMs: 300_000 }
  );
  let topFiles = [];
  let payload = result.stdout;
  try {
    const parsed = JSON.parse(result.stdout);
    topFiles = Array.isArray(parsed.topFiles) ? parsed.topFiles : [];
    payload = parsed.payload ?? result.stdout;
  } catch {
    topFiles = [];
  }
  const score = scoreTaskResult(task, { payload, topFiles });
  return {
    status: result.status === 0 ? 'completed' : 'tool_error',
    niche: task.niche,
    ...score,
    payloadBytes: countUtf8Bytes(payload),
    estimatedTokens: estimateTokens(countUtf8Bytes(payload)),
    queryElapsedMs: (() => {
      try {
        return JSON.parse(result.stdout || '{}').queryElapsedMs ?? result.durationMs;
      } catch {
        return result.durationMs;
      }
    })(),
    indexElapsedMs,
    topFiles
  };
}

function rankRepomixPack(packText, query, limit) {
  const tokens = tokenizeQuery(query);
  const sections = packText.split(/\n={32}\n/);
  const scores = new Map();
  for (const section of sections) {
    const fileMatch = section.match(/^File:\s+(.+)$/m);
    if (!fileMatch) continue;
    const filePath = fileMatch[1].trim();
    const lower = section.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (lower.includes(token)) score += 1;
    }
    if (score > 0) scores.set(filePath, score);
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([filePath]) => filePath.replace(/\\/g, '/'));
}

export function warmRepomixRepo(repoPath) {
  const started = Date.now();
  // npx is npx.cmd on Windows, which Node cannot spawn without a shell.
  const base = packageManagerInvocation(process.platform, 'npx', [
    '--yes',
    'repomix',
    '--stdout',
    '--quiet',
    '--style',
    'plain'
  ]);
  const result = runCommand(base.command, base.args, {
    cwd: repoPath,
    timeoutMs: 900_000,
    shell: base.shell
  });
  return {
    packText: result.stdout,
    indexElapsedMs: Date.now() - started,
    status: result.status === 0 ? 'completed' : 'setup_failed',
    error: result.status === 0 ? null : result.stderr || result.error
  };
}

export function runRepomixTask(task, packText, indexElapsedMs) {
  const started = Date.now();
  const topFiles = rankRepomixPack(packText, task.query, 5);
  const payload = topFiles.join('\n');
  const queryElapsedMs = Date.now() - started;
  const score = scoreTaskResult(task, { payload, topFiles });
  return {
    status: packText ? 'completed' : 'setup_failed',
    niche: task.niche,
    ...score,
    payloadBytes: countUtf8Bytes(packText.slice(0, 50_000)),
    estimatedTokens: estimateTokens(countUtf8Bytes(packText)),
    queryElapsedMs,
    indexElapsedMs,
    topFiles
  };
}
