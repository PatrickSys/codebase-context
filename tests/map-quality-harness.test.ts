import { describe, expect, it } from 'vitest';
import {
  combineMapQualitySummaries,
  evaluateMapQualityFixture,
  formatMapQualityReport
} from '../src/eval/map-quality-harness.js';
import type {
  MapQualityFixture,
  MapQualityProtocol,
  MapQualitySurfaceResult
} from '../src/eval/types.js';
import protocolFixture from './fixtures/map-quality-benchmark-protocol.json';

function createSurfaceResult(
  overrides: Partial<MapQualitySurfaceResult> = {}
): MapQualitySurfaceResult {
  return {
    markdown: [
      '# Codebase Map',
      'player queue store auth.interceptor spotify.service',
      'search_codebase {"query":"player api"} Use search_codebase for player api'
    ].join('\n'),
    map: {
      project: 'repo',
      mode: 'bounded',
      architecture: {
        layers: [{ name: 'player', fileCount: 4, hubFile: 'src/player/queue.store.ts' }],
        entrypoints: ['src/player/queue.store.ts'],
        hubFiles: ['src/auth/auth.interceptor.ts'],
        keyInterfaces: [
          {
            name: 'QueueStore',
            kind: 'class',
            file: 'src/player/queue.store.ts',
            importerCount: 3,
            signatureHint: 'class QueueStore'
          }
        ],
        apiSurface: [{ file: 'src/api/player-api.ts', exports: ['next', 'previous'] }],
        hotspots: [
          {
            file: 'src/player/queue.store.ts',
            importerCount: 3,
            importCount: 2,
            combined: 5
          }
        ]
      },
      activePatterns: [{ name: 'store', adoption: '90%', trend: 'Stable' }],
      bestExamples: [{ file: 'src/auth/auth.interceptor.ts', score: 0.98, reason: 'store' }],
      graphStats: { files: 10, edges: 18, avgDependencies: 1.8 },
      suggestedNextCalls: [
        {
          tool: 'search_codebase',
          args: { query: 'player api' },
          why: 'Use search_codebase to inspect player api behavior'
        }
      ],
      decisions: {
        startHere: {
          file: 'src/player/queue.store.ts',
          area: 'src/player',
          why: 'Entrypoint with nearby evidence in src/api/player-api.ts',
          supportingFiles: ['src/api/player-api.ts']
        },
        conventionJudgment: {
          normal: ['store (90%, Stable)'],
          minorityOrLegacy: [],
          why: 'The leading pattern is safe to follow.'
        },
        safeExemplar: {
          file: 'src/auth/auth.interceptor.ts',
          score: 0.98,
          reason: 'store',
          why: 'Highest-rated local example.'
        },
        nextMoves: [
          {
            tool: 'search_codebase',
            args: { query: 'player api' },
            why: 'Use search_codebase to inspect player api behavior'
          }
        ],
        structuralFooting: {
          layers: ['player (4)'],
          entrypoints: ['src/player/queue.store.ts'],
          hubs: ['src/auth/auth.interceptor.ts'],
          keyInterfaces: ['QueueStore -> src/player/queue.store.ts'],
          hotspots: ['src/player/queue.store.ts'],
          graph: '10 files / 18 edges / 1.8 avg deps'
        }
      }
    },
    ...overrides
  };
}

describe('map-quality harness', () => {
  const protocol = protocolFixture as MapQualityProtocol;

  it('scores axis matches and budget deterministically', async () => {
    const fixture: MapQualityFixture = {
      slice: 'development',
      lane: 'intrinsic',
      tasks: [
        {
          id: 'mq-01',
          title: 'owning area',
          question: 'Where should I start?',
          axes: {
            owning_area: ['player', 'queue'],
            first_read_files: ['queue.store', 'player-api'],
            safe_exemplar: ['auth.interceptor'],
            convention_judgment: ['store'],
            next_step: ['search_codebase', 'player api']
          }
        }
      ]
    };

    const summary = await evaluateMapQualityFixture({
      fixture,
      fixtureName: 'map-quality-angular-spotify-dev.json',
      protocol,
      rootPath: 'C:/repo',
      runner: async () => createSurfaceResult()
    });

    expect(summary.totalTasks).toBe(1);
    expect(summary.claimBearing).toBe(false);
    expect(summary.evidenceMode).toBe('development_smoke_substring_match');
    expect(summary.averageTaskScore).toBe(1);
    expect(summary.gate.status).toBe('passed');
    expect(summary.budget.renderedWithinBudget).toBe(true);
    expect(summary.budget.structuralWithinBudget).toBe(true);
    expect(summary.axisSummary.find((axis) => axis.axis === 'owning_area')?.passRate).toBe(1);
    expect(summary.results[0]?.axes).toHaveLength(5);
  });

  it('flags rendered-budget and structural-cap violations', async () => {
    const fixture: MapQualityFixture = {
      slice: 'claim',
      lane: 'intrinsic',
      tasks: [
        {
          id: 'mq-02',
          title: 'budget guard',
          question: 'Can this stay bounded?',
          axes: {
            justified_abstention: ['search_codebase']
          }
        }
      ]
    };

    const summary = await evaluateMapQualityFixture({
      fixture,
      fixtureName: 'map-quality-angular-spotify-claim.json',
      protocol,
      rootPath: 'C:/repo',
      runner: async () =>
        createSurfaceResult({
          markdown: 'x'.repeat(7000),
          map: {
            ...createSurfaceResult().map,
            architecture: {
              ...createSurfaceResult().map.architecture,
              entrypoints: Array.from({ length: 9 }, (_, index) => `src/entry-${index}.ts`),
              apiSurface: [{ file: 'src/api.ts', exports: ['a', 'b', 'c', 'd'] }]
            }
          }
        })
    });

    expect(summary.budget.renderedWithinBudget).toBe(false);
    expect(summary.budget.structuralWithinBudget).toBe(false);
    expect(summary.gate.status).toBe('failed');
    expect(summary.budget.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('rendered bytes'),
        'entrypoints exceed frozen structural cap',
        'api surface exports exceed frozen per-file structural cap'
      ])
    );
  });

  it('combines summaries and formats a compact report', async () => {
    const fixture: MapQualityFixture = {
      slice: 'development',
      lane: 'intrinsic',
      tasks: [
        {
          id: 'mq-03',
          title: 'next step',
          question: 'What next?',
          axes: {
            next_step: ['search_codebase']
          }
        }
      ]
    };

    const first = await evaluateMapQualityFixture({
      fixture,
      fixtureName: 'map-quality-angular-spotify-dev.json',
      protocol,
      rootPath: 'C:/repo-a',
      runner: async () => createSurfaceResult()
    });
    const second = await evaluateMapQualityFixture({
      fixture: { ...fixture, slice: 'support', lane: 'support' },
      fixtureName: 'map-quality-angular-spotify-support.json',
      protocol,
      rootPath: 'C:/repo-b',
      runner: async () => createSurfaceResult()
    });

    const combined = combineMapQualitySummaries([first, second]);
    const report = formatMapQualityReport({
      codebaseLabel: 'combined-suite',
      fixturePath: 'tests/fixtures/map-quality-benchmark-protocol.json',
      summary: combined
    });

    expect(combined.slice).toBe('mixed');
    expect(combined.lane).toBe('mixed');
    expect(combined.totalTasks).toBe(1);
    expect(combined.gate.status).toBe('passed');
    expect(report).toContain('Map Quality Eval Report');
    expect(report).toContain('development smoke evidence only');
    expect(report).toContain('Axis next_step');
  });

  it('fails the gate when axis patterns are missing', async () => {
    const fixture: MapQualityFixture = {
      slice: 'development',
      lane: 'intrinsic',
      tasks: [
        {
          id: 'mq-04',
          title: 'missing axis',
          question: 'What is missing?',
          axes: {
            owning_area: ['not-present'],
            next_step: ['search_codebase']
          }
        }
      ]
    };

    const summary = await evaluateMapQualityFixture({
      fixture,
      fixtureName: 'map-quality-angular-spotify-dev.json',
      protocol,
      rootPath: 'C:/repo',
      runner: async () => createSurfaceResult()
    });

    expect(summary.averageTaskScore).toBe(0.5);
    expect(summary.gate.status).toBe('failed');
    expect(summary.gate.reasons).toContain('axis pass rate 50% below required 100%');
    expect(summary.results[0]?.axes.find((axis) => axis.axis === 'owning_area')).toMatchObject({
      passed: false,
      missingPatterns: ['not-present']
    });
  });

  it('fails protocol validation for unlisted fixtures and undeclared axes', async () => {
    const fixture: MapQualityFixture = {
      slice: 'development',
      lane: 'intrinsic',
      tasks: [
        {
          id: 'mq-05',
          title: 'bad protocol',
          question: 'What is invalid?',
          axes: {
            owning_area: ['player']
          }
        }
      ]
    };
    const badProtocol: MapQualityProtocol = {
      ...protocol,
      scoring: {
        ...protocol.scoring,
        axes: protocol.scoring.axes.filter((axis) => axis !== 'owning_area')
      }
    };

    const summary = await evaluateMapQualityFixture({
      fixture,
      fixtureName: 'unlisted.json',
      protocol: badProtocol,
      rootPath: 'C:/repo',
      runner: async () => createSurfaceResult()
    });

    expect(summary.gate.status).toBe('failed');
    expect(summary.gate.reasons).toEqual(
      expect.arrayContaining([
        'fixture unlisted.json is not listed in protocol slices for intrinsic/development',
        'task mq-05 uses undeclared axis owning_area'
      ])
    );
  });

  it('does not allow support-only summaries to pass the intrinsic gate', async () => {
    const fixture: MapQualityFixture = {
      slice: 'support',
      lane: 'support',
      tasks: [
        {
          id: 'mq-06',
          title: 'support only',
          question: 'What next?',
          axes: {
            next_step: ['search_codebase']
          }
        }
      ]
    };
    const support = await evaluateMapQualityFixture({
      fixture,
      fixtureName: 'map-quality-angular-spotify-support.json',
      protocol,
      rootPath: 'C:/repo',
      runner: async () => createSurfaceResult()
    });

    const combined = combineMapQualitySummaries([support]);

    expect(support.gate.status).toBe('passed');
    expect(combined.gate.status).toBe('failed');
    expect(combined.gate.reasons).toContain(
      'support-only map-quality runs cannot satisfy the intrinsic gate'
    );
  });
});
