import { promises as fs } from 'node:fs';
import { INTELLIGENCE_FILENAME, KEYWORD_INDEX_FILENAME } from '../constants/codebase-context.js';
import { assertEmbeddingRuntimeAvailable } from '../embeddings/index.js';
import { IndexCorruptedError } from '../errors/index.js';
import { assertStorageRuntimeAvailable } from '../storage/index.js';
import type { IndexingStats } from '../types/index.js';
import type { AutoRefreshController } from './auto-refresh.js';
import {
  currentIndexSnapshot,
  resolveIndexArtifact,
  withAvailableIndexSnapshot
} from './index-generation.js';
import {
  hasCommittedIndex,
  readIndexMeta,
  validateIndexArtifacts,
  type IndexMeta
} from './index-meta.js';
import type { IndexSignal } from './index-signal.js';
import type { CodebaseIndexer } from './indexer.js';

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
  hasStoredInputChanges(meta: IndexMeta): Promise<boolean>;
  refresh(): void;
  recover(): void;
}

export type IndexBlock = { status: 'indexing' | 'error'; message: string; index?: IndexSignal };
export const indexRebuildMessage = 'Index rebuild in progress. Check indexing status, then retry.';
const buildingIndex: IndexBlock = {
  status: 'indexing',
  message: 'Index build in progress. Check indexing status, then retry.'
};
const checkingIndex: IndexBlock = {
  status: 'indexing',
  message: 'Checking the stored index against current sources. Check indexing status, then retry.'
};

export function requireLiveWatcher(
  project: Pick<ProjectIndex, 'stopWatcher'>,
  watcher: IndexWatcher
): void {
  if (project.stopWatcher !== watcher) {
    throw new Error('Project watcher closed during index verification. Retry the request.');
  }
}

function reconnectAfterRepair(reason: string): IndexBlock {
  return {
    status: 'error',
    message: `${reason} Reconnect the MCP client after repairing the index.`
  };
}

interface IndexIntegrity {
  requestedSkipEmbedding(): boolean | undefined;
  rebuild(): void;
}

async function validatePublicationArtifacts(rootPath: string, meta: IndexMeta): Promise<void> {
  try {
    await validateIndexArtifacts(rootPath, meta);
  } catch (error) {
    if (error instanceof IndexCorruptedError) throw error;
    throw new IndexCorruptedError(error instanceof Error ? error.message : String(error));
  }
}

function recoverCorruptIndex(reason: string, rebuild: () => void): IndexSignal {
  console.error(`[Index] ${reason}`);
  console.error('[Auto-Heal] Triggering background re-index...');
  rebuild();
  return {
    status: 'indexing',
    confidence: 'low',
    action: 'rebuild-started',
    reason: `Auto-heal triggered: ${reason}`
  };
}

async function requireValidIndex(
  rootPath: string,
  integrity: IndexIntegrity
): Promise<IndexSignal> {
  const meta = await readIndexMeta(rootPath);
  await validatePublicationArtifacts(rootPath, meta);

  const requestedSkipEmbedding = integrity.requestedSkipEmbedding();
  if (
    requestedSkipEmbedding !== undefined &&
    (meta.artifacts.vectorDb.embeddingEnabled ?? true) !== !requestedSkipEmbedding
  ) {
    const reason = `Index embedding mode differs from explicit configuration; rebuilding ${rootPath}`;
    console.error(`[Index] ${reason}`);
    integrity.rebuild();
    return {
      status: 'indexing',
      confidence: 'low',
      action: 'rebuild-started',
      reason
    };
  }

  // Optional artifact presence informs confidence.
  const intelligence = await resolveIndexArtifact(rootPath, INTELLIGENCE_FILENAME, meta);
  const hasIntelligence = await fs.access(intelligence).then(
    () => true,
    () => false
  );

  return {
    status: 'ready',
    confidence: hasIntelligence ? 'high' : 'low',
    action: 'served',
    ...(hasIntelligence ? {} : { reason: 'Optional intelligence artifact missing' })
  };
}

export async function ensureValidIndexOrAutoHeal(
  project: Pick<ProjectIndex, 'rootPath' | 'indexState'>,
  integrity: IndexIntegrity
): Promise<IndexSignal> {
  if (project.indexState.status === 'indexing' && !(await hasCommittedIndex(project.rootPath))) {
    return {
      status: 'indexing',
      confidence: 'low',
      action: 'served',
      reason: 'Indexing in progress'
    };
  }

  try {
    return await requireValidIndex(project.rootPath, integrity);
  } catch (error) {
    if (error instanceof IndexCorruptedError) {
      return recoverCorruptIndex(error.message, integrity.rebuild);
    }

    throw error;
  }
}

/** Freshness proofs and verification state for one project. */
export class IndexFreshness {
  private check?: Promise<IndexBlock | undefined>;
  /** Last publication examined or produced, including a failed reconciliation. */
  private observedBuildId?: string;
  /** Source inputs verified for this publication after this watcher became live. */
  private proof?: { buildId: string; watcher: IndexWatcher; changeRevision: number };
  private recoveryBuildId?: string | null;

  recordBuild(buildId?: string): void {
    if (buildId) this.observedBuildId = buildId;
    delete this.recoveryBuildId;
  }

  recordRecoveryAttempt(rootPath: string): void {
    this.recoveryBuildId = currentIndexSnapshot(rootPath)?.meta.buildId ?? null;
  }

  invalidate(): void {
    delete this.proof;
  }

  takeQueuedRefresh(project: Pick<ProjectIndex, 'indexState' | 'autoRefresh'>): boolean {
    const { status } = project.indexState;
    const canRefresh = status === 'ready' || (status === 'error' && this.proof);
    if (!canRefresh || this.check || !project.autoRefresh.consumeQueuedRefresh('ready')) {
      return false;
    }
    this.invalidate();
    return true;
  }

  async withSnapshot<T>(
    project: ProjectIndex,
    watcher: IndexWatcher,
    verification: IndexVerification,
    operation: (blocked: IndexBlock | undefined) => Promise<T>
  ): Promise<T> {
    // Read the publication for every request. Verification and readers share this pin.
    let snapshotEntered = false;
    try {
      return await withAvailableIndexSnapshot(project.rootPath, async () => {
        snapshotEntered = true;
        return operation(await this.reconcileProjectIndex(project, watcher, verification));
      });
    } catch (error) {
      if (snapshotEntered || !(error instanceof IndexCorruptedError)) throw error;
      requireLiveWatcher(project, watcher);
      return operation(this.recoverInvalidIndex(project, verification, error.message));
    }
  }

  private recoverInvalidIndex(
    project: ProjectIndex,
    verification: IndexVerification,
    reason: string
  ): IndexBlock {
    this.invalidate();
    const state = project.indexState;
    if (state.status === 'indexing') return buildingIndex;
    // Keep a rebuild's own error visible instead of restarting it on each poll.
    if (
      state.status === 'error' &&
      this.recoveryBuildId === (currentIndexSnapshot(project.rootPath)?.meta.buildId ?? null)
    ) {
      return { status: 'error', message: state.error ?? 'Index recovery failed.' };
    }
    this.recordRecoveryAttempt(project.rootPath);
    return {
      status: 'indexing',
      message: indexRebuildMessage,
      index: recoverCorruptIndex(reason, verification.recover)
    };
  }

  private async verifyPublishedIndex(
    project: ProjectIndex,
    watcher: IndexWatcher,
    meta: IndexMeta,
    verification: IndexVerification,
    alreadyVerified: boolean
  ): Promise<IndexBlock | undefined> {
    const state = project.indexState;
    const recovering = state.status === 'error';
    const replacing = this.observedBuildId !== undefined && this.observedBuildId !== meta.buildId;
    const retainError = recovering && this.observedBuildId === meta.buildId;
    const legacy = meta.artifacts.keywordIndex.path === KEYWORD_INDEX_FILENAME;
    let verificationPasses = 0;
    let changeRevision: number;
    let changedDuringVerification: boolean;
    let hasInputChanges: boolean;
    let failure: string | undefined;

    do {
      verificationPasses++;
      changeRevision = project.autoRefresh.changeRevision;
      hasInputChanges = false;
      failure = undefined;
      try {
        if (recovering || replacing) {
          await validatePublicationArtifacts(project.rootPath, meta);
        }

        if (legacy && (recovering || replacing) && !retainError) {
          throw new IndexCorruptedError('The replacement index has no generation to verify.');
        }
        if (!legacy && (!alreadyVerified || this.proof?.changeRevision !== changeRevision)) {
          hasInputChanges = await verification.hasStoredInputChanges(meta);
        }
        if (
          (recovering || replacing) &&
          !retainError &&
          meta.artifacts.vectorDb.embeddingEnabled !== false
        ) {
          assertEmbeddingRuntimeAvailable();
          assertStorageRuntimeAvailable();
        }
      } catch (error) {
        if (error instanceof IndexCorruptedError) {
          requireLiveWatcher(project, watcher);
          return this.recoverInvalidIndex(project, verification, error.message);
        }
        failure = error instanceof Error ? error.message : String(error);
      }
      requireLiveWatcher(project, watcher);
      changedDuringVerification = changeRevision !== project.autoRefresh.changeRevision;
    } while (changedDuringVerification && verificationPasses < 3);

    if (retainError) {
      if (
        alreadyVerified &&
        !changedDuringVerification &&
        this.proof?.changeRevision === changeRevision
      )
        return;
      return { status: 'error', message: state.error ?? 'Index verification failed.' };
    }
    this.observedBuildId = meta.buildId;
    if (!changedDuringVerification && (failure || (hasInputChanges && recovering))) {
      const reason = failure ?? 'The replacement index does not match the current project inputs.';
      const blocked =
        recovering || replacing
          ? reconnectAfterRepair(reason)
          : { status: 'error' as const, message: reason };
      delete this.proof;
      state.status = 'error';
      state.error = blocked.message;
      return blocked;
    }
    if (changedDuringVerification || hasInputChanges) {
      delete this.proof;
      if (state.status !== 'indexing') verification.refresh();
      return checkingIndex;
    }

    project.autoRefresh.reset();
    this.proof = { buildId: meta.buildId, watcher, changeRevision };
    if (state.status !== 'indexing' && (recovering || replacing)) {
      delete this.recoveryBuildId;
      delete state.error;
      delete state.indexer;
      delete state.stats;
      delete state.lastIndexed;
    }
    if (state.status === 'idle' || recovering) state.status = 'ready';
  }

  private async reconcileProjectIndex(
    project: ProjectIndex,
    watcher: IndexWatcher,
    verification: IndexVerification
  ): Promise<IndexBlock | undefined> {
    while (this.check) await this.check.catch(() => undefined);
    requireLiveWatcher(project, watcher);

    const meta = currentIndexSnapshot(project.rootPath)?.meta;
    const state = project.indexState;
    if (!meta) {
      if (state.status === 'indexing') return buildingIndex;
      if (this.observedBuildId) {
        return this.recoverInvalidIndex(
          project,
          verification,
          'The published index could not be opened.'
        );
      }
      return;
    }

    const proof = this.proof;
    const alreadyVerified =
      proof?.buildId === meta.buildId &&
      proof.watcher === watcher &&
      proof.changeRevision === project.autoRefresh.changeRevision;
    if (alreadyVerified && state.status !== 'error') return;
    if (this.observedBuildId === meta.buildId && state.status === 'indexing') return checkingIndex;

    const check = this.verifyPublishedIndex(project, watcher, meta, verification, alreadyVerified);
    this.check = check;
    try {
      return await check;
    } finally {
      delete this.check;
    }
  }
}
