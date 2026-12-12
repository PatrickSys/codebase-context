import { IndexCorruptedError } from '../errors/index.js';
import type { IndexingStats } from '../types/index.js';
import type { AutoRefreshController } from './auto-refresh.js';
import { currentIndexSnapshot, withAvailableIndexSnapshot } from './index-generation.js';
import { validateIndexArtifacts, type IndexMeta } from './index-meta.js';
import type { IndexSignal } from './index-signal.js';
import type { CodebaseIndexer } from './indexer.js';
import { readReferenceManifest } from './manifest.js';

export interface IndexState {
  status: 'idle' | 'indexing' | 'ready' | 'error';
  lastIndexed?: Date;
  stats?: IndexingStats;
  error?: string;
  indexer?: CodebaseIndexer;
}

type IndexWatcher = () => Promise<void>;

interface ProjectIndex {
  rootPath: string;
  indexState: IndexState;
  autoRefresh: AutoRefreshController;
  stopWatcher?: IndexWatcher;
}

interface IndexVerification {
  skipEmbedding?: boolean;
  hasStoredInputChanges(meta: IndexMeta): Promise<boolean>;
  build(incremental: boolean): void;
}

type IndexBlock = { status: 'indexing' | 'error'; message: string; index?: IndexSignal };
export type IndexDecision = IndexBlock | { status: 'ready'; index: IndexSignal };
const buildingIndex: IndexBlock = {
  status: 'indexing',
  message: 'Index build in progress. Check indexing status, then retry.',
  index: { status: 'indexing', confidence: 'low', action: 'rebuild-started' }
};
const checkingIndex: IndexBlock = {
  status: 'indexing',
  message: 'Checking the stored index against current sources. Check indexing status, then retry.'
};
const unavailable: IndexBlock = {
  status: 'error',
  message: 'Project watcher unavailable. Check directory access and retry the request.'
};

function indexingError(state: IndexState): IndexBlock {
  return { status: 'error', message: state.error ?? 'Index recovery failed.' };
}

export type IndexRequest = 'read' | 'status' | 'watcher';
type Repair = 'damage' | 'mode' | 'inputs' | 'reader';

/** A proof permits a read. An attempt only suppresses repeat writes on identical polls. */
export class IndexFreshness {
  private proof?: { buildId: string; watcher: IndexWatcher; revision: number };
  private attempt?: { buildId?: string; revision: number; cause: Repair };
  private failedManualRefresh?: { previousBuildId: string | undefined };
  private check?: Promise<IndexBlock | undefined>;

  invalidate(): void {
    delete this.proof;
    delete this.attempt;
  }

  recordBuild(
    project: ProjectIndex,
    watcher: IndexWatcher | undefined,
    revision: number,
    buildId?: string
  ): void {
    this.invalidate();
    delete this.failedManualRefresh;
    // A handshake build or a build that outlived its watcher still needs comparison.
    if (!watcher || project.stopWatcher !== watcher || !buildId) return;
    this.proof = { buildId, watcher, revision };
    project.autoRefresh.acknowledge(revision);
  }

  recordAttempt(project: ProjectIndex, cause: Repair): void {
    delete this.proof;
    this.attempt = {
      cause,
      buildId: currentIndexSnapshot(project.rootPath)?.meta.buildId,
      revision: project.autoRefresh.changeRevision
    };
  }

  recordManualFailure(previousBuildId: string | undefined): void {
    this.failedManualRefresh = { previousBuildId };
  }

  /** Keep a debounce that expires inside a comparison or writer alive. */
  refreshPending(project: ProjectIndex, defer: () => void, refresh: () => void): void {
    if (!project.autoRefresh.pending) return;
    if (this.check || project.indexState.status === 'indexing') return defer();
    // A read may have tried and failed before the timer expired. The timer
    // still owns one retry for this uncovered revision.
    delete this.attempt;
    refresh();
  }

  async withSnapshot<T>(
    project: ProjectIndex,
    watcher: IndexWatcher | undefined,
    verification: IndexVerification,
    operation: (result: IndexDecision) => Promise<T>,
    request: IndexRequest
  ): Promise<T> {
    if (!watcher || project.stopWatcher !== watcher) {
      return operation(this.watcherUnavailable(project, request));
    }
    let entered = false;
    try {
      return await withAvailableIndexSnapshot(project.rootPath, async () => {
        entered = true;
        const decision = await this.classify(project, watcher, verification, request);
        return operation(
          project.stopWatcher === watcher ? decision : this.watcherUnavailable(project, request)
        );
      });
    } catch (error) {
      if (entered || !(error instanceof IndexCorruptedError)) throw error;
      return operation(this.repair(project, verification, 'damage', error.message));
    }
  }

  private watcherUnavailable(project: ProjectIndex, request: IndexRequest): IndexBlock {
    const state = project.indexState;
    if (state.status === 'error' && this.failedManualRefresh) {
      return request === 'status' ? indexingError(state) : unavailable;
    }
    if (!project.stopWatcher && state.status !== 'indexing') {
      state.status = 'error';
      state.error = unavailable.message;
    }
    return unavailable;
  }

  private sameAttempt(project: ProjectIndex, cause: Repair): boolean {
    return (
      this.attempt?.cause === cause &&
      this.attempt.buildId === currentIndexSnapshot(project.rootPath)?.meta.buildId &&
      this.attempt.revision === project.autoRefresh.changeRevision
    );
  }

  private repair(
    project: ProjectIndex,
    verification: IndexVerification,
    cause: Repair,
    reason: string
  ): IndexBlock {
    const state = project.indexState;
    if (state.status === 'indexing') return buildingIndex;
    if (state.status === 'error' && this.sameAttempt(project, cause)) {
      return { status: 'error', message: `Indexer error: ${state.error ?? reason}` };
    }
    this.recordAttempt(project, cause);
    verification.build(cause === 'inputs');
    if (cause === 'inputs') return checkingIndex;
    console.error(`[Auto-Heal] ${reason}`);
    return {
      status: 'indexing',
      message: 'Index rebuild in progress. Check indexing status, then retry.',
      index: { status: 'indexing', confidence: 'low', action: 'rebuild-started', reason }
    };
  }

  private async classify(
    project: ProjectIndex,
    watcher: IndexWatcher,
    verification: IndexVerification,
    request: IndexRequest
  ): Promise<IndexDecision> {
    const { rootPath, indexState: state, autoRefresh } = project;
    const pin = currentIndexSnapshot(rootPath);
    const failedManualRefresh = this.failedManualRefresh;
    const manualFailedOnPin =
      state.status === 'error' &&
      failedManualRefresh !== undefined &&
      failedManualRefresh.previousBuildId === pin?.meta.buildId;
    if (request === 'status' && manualFailedOnPin) return indexingError(state);
    if (!pin)
      return this.repair(project, verification, 'damage', 'Index metadata missing or unreadable.');
    const { meta } = pin;

    // Check artifact identity on every pin, even when the source proof is reusable.
    // Do not hold the source-check slot across I/O on a warm publication.
    const before = state.stats;
    try {
      await validateIndexArtifacts(rootPath, meta);
      if (meta.artifacts.manifest || meta.indexingInputs)
        await readReferenceManifest(rootPath, meta);
    } catch (error) {
      return this.repair(
        project,
        verification,
        'damage',
        error instanceof Error ? error.message : String(error)
      );
    }

    while (this.check) await this.check;
    if (project.stopWatcher !== watcher) return unavailable;
    if (state.stats !== before && state.stats?.buildId !== meta.buildId) return checkingIndex;
    if (
      verification.skipEmbedding !== undefined &&
      verification.skipEmbedding !== (meta.artifacts.vectorDb.embeddingEnabled === false)
    ) {
      return this.repair(
        project,
        verification,
        'mode',
        'Index embedding mode differs from explicit configuration.'
      );
    }

    const proven =
      this.proof?.watcher === watcher &&
      this.proof.buildId === meta.buildId &&
      this.proof.revision === autoRefresh.changeRevision;
    if (request === 'status' && state.status === 'error' && this.sameAttempt(project, 'reader')) {
      return indexingError(state);
    }
    if (!proven || (state.status === 'error' && !manualFailedOnPin)) {
      if (state.status === 'indexing' && this.attempt)
        return this.attempt.cause === 'inputs' ? checkingIndex : buildingIndex;
      this.check = this.compare(project, watcher, meta, verification, request);
      try {
        const blocked = await this.check;
        if (blocked) return blocked;
      } finally {
        delete this.check;
      }
    }
    const hasIntelligence = pin.validated?.hasIntelligence;
    return {
      status: 'ready',
      index: {
        status: 'ready',
        confidence: hasIntelligence ? 'high' : 'low',
        action: 'served',
        ...(hasIntelligence ? {} : { reason: 'Optional intelligence artifact missing' })
      }
    };
  }

  private async compare(
    project: ProjectIndex,
    watcher: IndexWatcher,
    meta: IndexMeta,
    verification: IndexVerification,
    request: IndexRequest
  ): Promise<IndexBlock | undefined> {
    const { indexState: state, autoRefresh } = project;
    const before = state.stats;
    const status = state.status;
    for (let pass = 0; pass < 3; pass++) {
      const revision = autoRefresh.changeRevision;
      let changed: boolean;
      try {
        changed = await verification.hasStoredInputChanges(meta);
      } catch (error) {
        if (project.stopWatcher !== watcher) return unavailable;
        if (error instanceof IndexCorruptedError)
          return this.repair(project, verification, 'damage', error.message);
        delete this.proof;
        return { status: 'error', message: error instanceof Error ? error.message : String(error) };
      }
      if (project.stopWatcher !== watcher) return unavailable;
      if (revision !== autoRefresh.changeRevision) continue;
      if (state.status !== status || state.stats !== before) return checkingIndex;
      if (changed) {
        // A stale external repair cannot clear a writer error. Leave the live
        // notification for the debounced retry, even when a read got here first.
        if (
          request !== 'watcher' &&
          state.status === 'error' &&
          this.attempt &&
          this.attempt.buildId !== meta.buildId
        ) {
          // A settings-only mismatch has no new notification. Allow the
          // next request to reconcile it after reporting the stale repair.
          if (revision === this.attempt.revision) delete this.attempt;
          return {
            status: 'error',
            message:
              'The replacement index is stale. Retry after refresh or reconnect the MCP client after repair.'
          };
        }
        break;
      }
      autoRefresh.acknowledge(revision);
      this.proof = { buildId: meta.buildId, watcher, revision };
      // The pinned build is still current. Leave the running refresh in charge of its status.
      if (state.status === 'indexing') return;
      delete this.attempt;
      // Serving an unchanged publication leaves the requested write's result intact.
      if (state.status === 'error' && this.failedManualRefresh?.previousBuildId === meta.buildId)
        return;
      delete this.failedManualRefresh;
      if (state.stats?.buildId !== meta.buildId || state.status === 'error') {
        delete state.indexer;
        delete state.stats;
        delete state.lastIndexed;
      }
      delete state.error;
      state.status = 'ready';
      return;
    }
    return this.repair(project, verification, 'inputs', 'Stored sources changed.');
  }
}
