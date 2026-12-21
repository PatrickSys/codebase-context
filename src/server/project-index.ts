import { promises as fs } from 'node:fs';
import path from 'node:path';
import { EXCLUDED_GLOB_PATTERNS } from '../constants/codebase-context.js';
import type { IndexDecision, IndexRequest } from '../core/index-freshness.js';
import { resolveIndexArtifact } from '../core/index-generation.js';
import { readIndexMeta } from '../core/index-meta.js';
import {
  CodebaseIndexer,
  formatIndexingCompleteLine,
  type IndexerOptions
} from '../core/indexer.js';
import { parseGitLogLineToMemory } from '../memory/git-memory.js';
import { appendMemoryFile } from '../memory/store.js';
import { makeLegacyPaths, type ProjectState } from '../project-state.js';
import type { ToolPaths } from '../tools/types.js';

/**
 * Check if file/directory exists
 */
async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Migrate legacy file structure to .codebase-context/ folder.
 * Idempotent, fail-safe. Rollback compatibility is not required.
 */
async function migrateToNewStructure(
  paths: ToolPaths,
  legacyPaths: ReturnType<typeof makeLegacyPaths>
): Promise<boolean> {
  let migrated = false;

  try {
    await fs.mkdir(paths.baseDir, { recursive: true });

    // intelligence.json
    if (!(await fileExists(paths.intelligence))) {
      if (await fileExists(legacyPaths.intelligence)) {
        await fs.copyFile(legacyPaths.intelligence, paths.intelligence);
        migrated = true;
        if (process.env.CODEBASE_CONTEXT_DEBUG) {
          console.error('[DEBUG] Migrated intelligence.json');
        }
      }
    }

    // index.json (keyword index)
    if (!(await fileExists(paths.keywordIndex))) {
      if (await fileExists(legacyPaths.keywordIndex)) {
        await fs.copyFile(legacyPaths.keywordIndex, paths.keywordIndex);
        migrated = true;
        if (process.env.CODEBASE_CONTEXT_DEBUG) {
          console.error('[DEBUG] Migrated index.json');
        }
      }
    }

    // Vector DB directory
    if (!(await fileExists(paths.vectorDb))) {
      if (await fileExists(legacyPaths.vectorDb)) {
        await fs.rename(legacyPaths.vectorDb, paths.vectorDb);
        migrated = true;
        if (process.env.CODEBASE_CONTEXT_DEBUG) {
          console.error('[DEBUG] Migrated vector database');
        }
      }
    }

    return migrated;
  } catch (error) {
    if (process.env.CODEBASE_CONTEXT_DEBUG) {
      console.error('[DEBUG] Migration error:', error);
    }
    return false;
  }
}

export async function shouldReindex(paths: ToolPaths): Promise<boolean> {
  try {
    await fs.access(await resolveIndexArtifact(path.dirname(paths.baseDir), 'index.json'));
    return false;
  } catch {
    return true;
  }
}

/**
 * Extract memories from conventional git commits (refactor:, migrate:, fix:, revert:).
 * Scans last 90 days. Deduplicates via content hash. Zero friction alternative to manual memory.
 */
async function extractGitMemories(rootPath: string, memoryPath: string): Promise<number> {
  // Quick check: skip if not a git repo
  if (!(await fileExists(path.join(rootPath, '.git')))) return 0;

  const { execSync } = await import('child_process');

  let log: string;
  try {
    // Format: ISO-date<TAB>hash subject  (e.g. "2026-01-15T10:00:00+00:00\tabc1234 fix: race condition")
    log = execSync('git log --format="%aI\t%h %s" --since="90 days ago" --no-merges', {
      cwd: rootPath,
      encoding: 'utf-8',
      timeout: 5000
    }).trim();
  } catch {
    // Git not available or command failed — silently skip
    return 0;
  }

  if (!log) return 0;

  const lines = log.split('\n').filter(Boolean);
  let added = 0;

  for (const line of lines) {
    const parsedMemory = parseGitLogLineToMemory(line);
    if (!parsedMemory) continue;

    const result = await appendMemoryFile(memoryPath, parsedMemory);
    if (result.status === 'added') added++;
  }

  return added;
}

export function createProjectIndexing(bootstrapSkipEmbedding?: boolean) {
  function createProjectIndexer(
    project: ProjectState,
    options: Pick<IndexerOptions, 'incrementalOnly' | 'onProgress'> = {},
    skipEmbedding = project.runtimeOverrides.skipEmbedding ?? bootstrapSkipEmbedding
  ): CodebaseIndexer {
    const { runtimeOverrides } = project;
    return new CodebaseIndexer({
      rootPath: project.rootPath,
      config: {
        ...(runtimeOverrides.extraExcludePatterns?.length
          ? { exclude: [...EXCLUDED_GLOB_PATTERNS, ...runtimeOverrides.extraExcludePatterns] }
          : {}),
        ...(runtimeOverrides.parsing ? { parsing: runtimeOverrides.parsing } : {}),
        ...(skipEmbedding !== undefined ? { skipEmbedding } : {})
      },
      projectOptions: {
        preferredAnalyzer: runtimeOverrides.preferredAnalyzer,
        extraFileExtensions: runtimeOverrides.extraSourceExtensions
      },
      ...options
    });
  }

  async function performIndexing(
    project: ProjectState,
    incrementalOnly?: boolean,
    skipEmbedding?: boolean,
    watchForManualRefresh?: () => Promise<ProjectState['stopWatcher']>
  ): Promise<void> {
    if (project.indexState.status === 'indexing') return;
    project.indexState.status = 'indexing';
    delete project.indexState.error;
    const mode = incrementalOnly ? 'incremental' : 'full';
    console.error(`Indexing (${mode}): ${project.rootPath}`);

    let previousBuildId: string | undefined;
    try {
      if (watchForManualRefresh) {
        const previous = await readIndexMeta(project.rootPath).catch(() => undefined);
        previousBuildId = previous?.buildId;
      }
      // The manual request owns the writer slot while the watcher starts.
      const watcher = watchForManualRefresh
        ? await watchForManualRefresh()
        : project.watcherReady
          ? undefined
          : project.stopWatcher;
      const revision = project.autoRefresh.changeRevision;
      let lastLoggedProgress = { phase: '', percentage: -1 };
      const indexer = createProjectIndexer(
        project,
        {
          incrementalOnly,
          onProgress: (progress) => {
            // Only log when phase or percentage actually changes (prevents duplicate logs)
            const shouldLog =
              progress.phase !== lastLoggedProgress.phase ||
              (progress.percentage % 10 === 0 &&
                progress.percentage !== lastLoggedProgress.percentage);

            if (shouldLog) {
              console.error(`[${progress.phase}] ${progress.percentage}%`);
              lastLoggedProgress = { phase: progress.phase, percentage: progress.percentage };
            }
          }
        },
        skipEmbedding
      );

      project.indexState.indexer = indexer;
      const stats = await indexer.index();

      project.indexState.lastIndexed = new Date();
      project.indexState.stats = stats;

      console.error(formatIndexingCompleteLine(stats));
      if (skipEmbedding !== undefined) project.runtimeOverrides.skipEmbedding = skipEmbedding;
      project.indexFreshness.recordBuild(project, watcher, revision, stats.buildId);
      project.indexState.status = 'ready';
    } catch (error) {
      if (watchForManualRefresh) project.indexFreshness.recordManualFailure(previousBuildId);
      project.indexState.status = 'error';
      project.indexState.error = error instanceof Error ? error.message : String(error);
      console.error('Indexing failed:', project.indexState.error);
      return;
    }

    try {
      const added = await extractGitMemories(project.rootPath, project.paths.memory);
      if (added > 0) console.error(`[git-memory] Extracted ${added} new memories from git history`);
    } catch {
      // Git memory extraction is optional and does not affect the index status.
    }
  }

  /** The handshake may build an index, but only a request can verify it for serving. */
  async function ensureProjectInitialized(project: ProjectState): Promise<void> {
    if (project.initPromise) return project.initPromise;
    if (project.indexState.status !== 'idle') return;

    project.initPromise = (async () => {
      // Migrate legacy structure
      try {
        const legacyPaths = makeLegacyPaths(project.rootPath);
        const migrated = await migrateToNewStructure(project.paths, legacyPaths);
        if (migrated && process.env.CODEBASE_CONTEXT_DEBUG) {
          console.error(`[DEBUG] Migrated to .codebase-context/ structure: ${project.rootPath}`);
        }
      } catch {
        // Non-fatal
      }

      if ((await shouldReindex(project.paths)) && project.indexState.status === 'idle') {
        project.indexFreshness.recordAttempt(project, 'damage');
        void performIndexing(project);
      }
    })().finally(() => {
      delete project.initPromise;
    });
    await project.initPromise;
  }

  function withProjectSnapshot<T>(
    project: ProjectState,
    watcher: ProjectState['stopWatcher'],
    operation: (result: IndexDecision) => Promise<T>,
    request: IndexRequest
  ): Promise<T> {
    return project.indexFreshness.withSnapshot(
      project,
      watcher,
      {
        skipEmbedding: project.runtimeOverrides.skipEmbedding ?? bootstrapSkipEmbedding,
        hasStoredInputChanges: (meta) => createProjectIndexer(project).hasStoredInputChanges(meta),
        build: (incremental) => void performIndexing(project, incremental)
      },
      operation,
      request
    );
  }

  return { ensureProjectInitialized, performIndexing, withProjectSnapshot };
}
