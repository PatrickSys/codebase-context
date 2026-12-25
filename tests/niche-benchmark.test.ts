import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  extractSearchFilesFromJson,
  parseJCodeMunchPayload
} from '../scripts/lib/niche-benchmark/lanes.mjs';
import { packageManagerInvocation } from '../scripts/lib/package-manager-invocation.mjs';
import { aggregateLaneResults, scoreTaskResult } from '../scripts/lib/niche-benchmark/scoring.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
  readFileSync(path.join(__dirname, 'fixtures', 'niche-benchmark-manifest.json'), 'utf8')
);
const protocol = JSON.parse(
  readFileSync(path.join(__dirname, 'fixtures', 'niche-benchmark-protocol.json'), 'utf8')
);

describe('niche benchmark fixtures', () => {
  it('still match the hashes recorded by the frozen evidence run', () => {
    // Line-ending conversion on checkout would change these; see .gitattributes.
    const evidence = JSON.parse(
      readFileSync(path.join(__dirname, '..', 'results', 'niche-benchmark-evidence.json'), 'utf8')
    );
    const sha256 = (name: string) =>
      createHash('sha256')
        .update(readFileSync(path.join(__dirname, 'fixtures', name)))
        .digest('hex');
    expect(sha256('niche-benchmark-manifest.json')).toBe(evidence.runMeta.manifestSha256);
    expect(sha256('niche-benchmark-protocol.json')).toBe(evidence.runMeta.protocolSha256);
  });

  it('freezes 18 tasks across three repos and three niches', () => {
    expect(manifest.tasks).toHaveLength(18);
    expect(manifest.repos).toHaveLength(3);
    const languages = new Set(manifest.repos.map((repo) => repo.language));
    expect(languages.size).toBeGreaterThanOrEqual(2);
    for (const niche of protocol.niches) {
      expect(manifest.tasks.filter((task) => task.niche === niche)).toHaveLength(6);
    }
  });

  it('lists credited prior-art comparators including ripgrep baseline', () => {
    const ids = protocol.comparators.map((comparator) => comparator.id);
    expect(ids).toEqual([
      'codebase-context',
      'jCodeMunch',
      'aider-repo-map',
      'repomix',
      'ripgrep'
    ]);
    for (const comparator of protocol.comparators) {
      expect(comparator.projectUrl).toMatch(/^https:\/\//);
      expect(comparator.credit.length).toBeGreaterThan(10);
    }
    expect(protocol.claimAllowed).toBe(false);
  });
});

describe('niche benchmark codebase-context lane', () => {
  it('reports absolute result paths relative to the checkout', () => {
    const repo = path.resolve('benchmark-repos', 'excalidraw');
    const files = extractSearchFilesFromJson(
      {
        results: [
          { file: path.join(repo, 'packages', 'data', 'json.ts') },
          { file: 'packages/data/blob.ts:12-40' },
          { path: path.join(repo, 'packages', 'data', 'json.ts') }
        ]
      },
      repo
    );
    expect(files).toEqual(['packages/data/json.ts', 'packages/data/blob.ts']);
  });
});

describe('niche benchmark jCodeMunch lane', () => {
  it('reads the file column and expands shortened paths', () => {
    const text = [
      '#MUNCH/1 tool=search_symbols enc=ss2',
      '',
      '@1=packages/data/json.ts',
      '',
      'result_count=3 __tables=s:results:id|name|kind|file|line|score|signature|summary',
      '',
      's,@1::save#function,save,function,@1,12,,"save(a, b)",',
      's,@1::load#function,load,function,@1,40,,,',
      's,app/main.ts::start#function,start,function,app/main.ts,3,,,'
    ].join('\n');
    const { topFiles } = parseJCodeMunchPayload(
      { content: [{ text }] },
      path.resolve('benchmark-repos', 'excalidraw')
    );
    expect(topFiles).toEqual(['packages/data/json.ts', 'app/main.ts']);
  });
});

describe('niche benchmark path containment', () => {
  // Windows paths are case-insensitive: the same checkout can come back with a
  // different drive or segment case than the one the runner was given.
  const winRepo = 'E:\\app\\Checkout';

  it('relativizes a differently-cased Windows path and dedupes it', () => {
    const files = extractSearchFilesFromJson(
      {
        results: [{ file: 'e:\\app\\checkout\\lib\\plain.ts' }, { file: 'lib/plain.ts' }]
      },
      winRepo,
      path.win32
    );
    expect(files).toEqual(['lib/plain.ts']);
    // The drive-stripped 'app/checkout/lib/plain.ts' used to match the pattern
    // and hand out top-3 credit for a file the checkout does not contain.
    expect(
      scoreTaskResult({ expectedFilePatterns: ['app'] } as never, { topFiles: files }).top3Hit
    ).toBe(false);
  });

  it('counts differently-cased Windows results as one rank slot', () => {
    const files = extractSearchFilesFromJson(
      {
        results: [
          { file: 'e:\\app\\checkout\\lib\\plain.ts' },
          { file: 'LIB\\PLAIN.TS' },
          { file: 'lib/other.ts' },
          { file: 'lib/target.ts' }
        ]
      },
      winRepo,
      path.win32
    );
    const score = scoreTaskResult({ expectedFilePatterns: ['lib/target.ts'] } as never, {
      topFiles: files
    });

    expect(files).toEqual(['lib/plain.ts', 'lib/other.ts', 'lib/target.ts']);
    expect(score.top3Hit).toBe(true);
    expect(score.firstRelevantHit).toBe(3);
  });

  it('keeps differently-cased POSIX results in separate rank slots', () => {
    const files = extractSearchFilesFromJson(
      { results: [{ file: 'lib/plain.ts' }, { file: 'LIB/plain.ts' }] },
      '/app/checkout',
      path.posix
    );

    expect(files).toEqual(['lib/plain.ts', 'LIB/plain.ts']);
  });

  it('drops absolute and relative results that resolve outside the checkout', () => {
    const outside = extractSearchFilesFromJson(
      {
        results: [
          { file: 'E:\\other\\checkout\\lib\\plain.ts' },
          { file: '../outside/lib/plain.ts' }
        ]
      },
      winRepo,
      path.win32
    );
    expect(outside).toEqual([]);
  });

  it('keeps the same-case control relative to the checkout', () => {
    const files = extractSearchFilesFromJson(
      { results: [{ file: 'E:\\app\\Checkout\\lib\\plain.ts' }] },
      winRepo,
      path.win32
    );
    expect(files).toEqual(['lib/plain.ts']);
  });
});

describe('niche benchmark scoring', () => {
  it('marks top-3 pattern hits without tuning scores upward', () => {
    const task = manifest.tasks.find((entry) => entry.id === 'as-sym-01');
    expect(task).toBeDefined();
    const hit = scoreTaskResult(task, {
      payload: 'player-api next track',
      topFiles: ['libs/shared/player-api.ts', 'other.ts']
    });
    expect(hit.top3Hit).toBe(true);
    const miss = scoreTaskResult(task, {
      payload: 'nothing useful',
      topFiles: ['README.md']
    });
    expect(miss.top3Hit).toBe(false);
  });

  it('aggregates lane metrics with failures visible', () => {
    const aggregated = aggregateLaneResults([
      {
        taskId: 't1',
        niche: 'symbol-retrieval',
        status: 'completed',
        top3Hit: true,
        usefulnessScore: 1,
        estimatedTokens: 100,
        queryElapsedMs: 10,
        indexElapsedMs: 50
      },
      {
        taskId: 't2',
        niche: 'edit-preflight',
        status: 'tool_error',
        top3Hit: false,
        usefulnessScore: 0,
        estimatedTokens: 0,
        queryElapsedMs: 0,
        indexElapsedMs: 0
      }
    ]);
    expect(aggregated.tasksCompleted).toBe(1);
    expect(aggregated.tasksFailed).toBe(1);
    expect(aggregated.top3HitRate).toBe(1);
  });
});

describe('niche benchmark process invocation', () => {
  it('runs package managers through a shell on win32 only', () => {
    // pnpm/npm/npx are .cmd shims on Windows, and Node >= 18.20.2 refuses to
    // spawn them without a shell (EINVAL; older versions report ENOENT).
    expect(packageManagerInvocation('win32', 'pnpm', ['run', 'build'])).toEqual({
      command: 'pnpm run build',
      args: [],
      shell: true
    });
    expect(packageManagerInvocation('linux', 'pnpm', ['run', 'build'])).toEqual({
      command: 'pnpm',
      args: ['run', 'build'],
      shell: false
    });
  });

  it('never passes an argument the Windows shell would re-split or interpret', () => {
    for (const unsafe of ['two words', 'a&b', 'x|y', '"quoted"', '%PATH%']) {
      expect(() => packageManagerInvocation('win32', 'npx', ['--yes', unsafe])).toThrow(
        /through the Windows shell/
      );
    }
    expect(packageManagerInvocation('linux', 'npx', ['two words']).args).toEqual(['two words']);
  });

  it('actually runs a package-manager shim on this platform', () => {
    // npm ships with Node, so this also runs where pnpm is not installed; on Windows
    // it is the same kind of .cmd shim as pnpm and npx.
    const invocation = packageManagerInvocation(process.platform, 'npm', ['--version']);
    const result = spawnSync(invocation.command, invocation.args, {
      encoding: 'utf8',
      shell: invocation.shell
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
