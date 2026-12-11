export interface AutoRefreshController {
  /** Advances for every tracked file notification, even when refresh is deferred. */
  readonly changeRevision: number;
  /**
   * Called when a file watcher detects a change.
   * Returns true when an incremental refresh should run immediately.
   */
  onFileChange: (deferRefresh: boolean) => boolean;
  /**
   * Returns true when a queued incremental refresh can run and consumes the queue.
   */
  consumeQueuedRefresh: (indexStatus: 'ready' | 'error' | 'idle' | 'indexing') => boolean;
  /** Marks all recorded changes handled without changing their revision. */
  reset: () => void;
}

export function createAutoRefreshController(): AutoRefreshController {
  let changeRevision = 0;
  let handledRevision = 0;

  return {
    get changeRevision() {
      return changeRevision;
    },
    onFileChange: (deferRefresh) => {
      changeRevision++;
      if (deferRefresh) return false;
      handledRevision = changeRevision;
      return true;
    },
    consumeQueuedRefresh: (indexStatus) => {
      if (indexStatus === 'indexing') {
        // Defensive: if called while indexing, do not clear the queue.
        return false;
      }
      const shouldRun = handledRevision !== changeRevision && indexStatus === 'ready';
      handledRevision = changeRevision;
      return shouldRun;
    },
    reset: () => {
      handledRevision = changeRevision;
    }
  };
}
