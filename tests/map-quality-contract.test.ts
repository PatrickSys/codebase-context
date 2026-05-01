import { describe, expect, it } from 'vitest';
import type {
  MapQualityFixture,
  MapQualityProtocol
} from '../src/eval/types.js';
import angularClaimFixture from './fixtures/map-quality-angular-spotify-claim.json';
import angularDevFixture from './fixtures/map-quality-angular-spotify-dev.json';
import excalidrawClaimFixture from './fixtures/map-quality-excalidraw-claim.json';
import excalidrawDevFixture from './fixtures/map-quality-excalidraw-dev.json';
import protocolFixture from './fixtures/map-quality-benchmark-protocol.json';
import supportFixture from './fixtures/map-quality-support-holdout.json';

describe('map-quality contract fixtures', () => {
  const protocol = protocolFixture as MapQualityProtocol;
  const intrinsicFixtures = [
    angularDevFixture,
    angularClaimFixture,
    excalidrawDevFixture,
    excalidrawClaimFixture
  ] as MapQualityFixture[];

  it('keeps intrinsic and support lanes separate', () => {
    expect(protocol.slices.intrinsic.development).toHaveLength(2);
    expect(protocol.slices.intrinsic.claimBearing).toHaveLength(2);
    expect(protocol.slices.support).toEqual(['map-quality-support-holdout.json']);
    expect(supportFixture.lane).toBe('support');
    expect(intrinsicFixtures.every((fixture) => fixture.lane === 'intrinsic')).toBe(true);
    expect(intrinsicFixtures.reduce((sum, fixture) => sum + fixture.tasks.length, 0)).toBe(24);
    expect(supportFixture.tasks).toHaveLength(4);
  });

  it('requires calibrated hybrid scoring and explicit abstention handling', () => {
    expect(protocol.scoring.posture).toBe('calibrated-hybrid');
    expect(protocol.scoring.calibration.required).toBe(true);
    expect(protocol.scoring.calibration.minimumTasks).toBeGreaterThanOrEqual(4);
    expect(protocol.scoring.axes).toContain('justified_abstention');
    expect(
      intrinsicFixtures.some((fixture) =>
        fixture.tasks.some((task) => (task.axes.justified_abstention ?? []).length > 0)
      )
    ).toBe(true);
  });

  it('ties claim-bearing slices to fresh-run requirements', () => {
    expect(protocol.freshRun.requireReindexForOfficialRuns).toBe(true);
    expect(protocol.freshRun.allowSkipReindexForClaimSlices).toBe(false);
    expect(protocol.freshRun.requireCurrentBuildForClaimSlices).toBe(true);
    expect(angularClaimFixture.slice).toBe('claim');
    expect(excalidrawClaimFixture.slice).toBe('claim');
  });

  it('freezes the rendered bounded-map budget and structural caps', () => {
    expect(protocol.budget.rendered.mode).toBe('bounded-map-markdown');
    expect(protocol.budget.rendered.maxBytes).toBe(6000);
    expect(protocol.budget.rendered.maxTokens).toBe(1500);
    expect(protocol.budget.structuralCaps).toEqual({
      entrypoints: 8,
      hubFiles: 5,
      keyInterfaces: 8,
      apiSurfaceFiles: 8,
      apiSurfaceExports: 3,
      hotspots: 5,
      bestExamples: 3
    });
    expect(protocol.scoring.failureConditions.supportLaneCannotOverrideIntrinsic).toBe(true);
  });
});
