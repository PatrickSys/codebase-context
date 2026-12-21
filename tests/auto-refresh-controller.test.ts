import { describe, it, expect } from 'vitest';
import { AutoRefreshController } from '../src/core/auto-refresh.js';

describe('AutoRefreshController', () => {
  it('marks a change pending immediately', () => {
    const controller = new AutoRefreshController();
    controller.onFileChange();
    expect(controller.pending).toBe(true);
  });

  it('leaves a notification during indexing pending after completion', () => {
    const controller = new AutoRefreshController();
    const started = controller.changeRevision;
    controller.onFileChange();
    controller.acknowledge(started);
    expect(controller.pending).toBe(true);
  });

  it('keeps an unacknowledged revision available for retry after failure', () => {
    const controller = new AutoRefreshController();
    controller.onFileChange();
    expect(controller.pending).toBe(true);
    controller.onFileChange();
    expect(controller.changeRevision).toBe(2);
    expect(controller.pending).toBe(true);
  });

  it('coalesces multiple covered changes even if an older check finishes late', () => {
    const controller = new AutoRefreshController();
    controller.onFileChange();
    const older = controller.changeRevision;
    controller.onFileChange();
    controller.acknowledge(controller.changeRevision);
    controller.acknowledge(older);
    expect(controller.pending).toBe(false);
  });
});
