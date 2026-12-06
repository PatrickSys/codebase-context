import type { SearchOptions, CodebaseSearcher } from '../core/search.js';
import type { CodebaseMapSummary } from '../types/index.js';

export interface EvalQuery {
  id: number;
  query: string;
  category: string;
  expectedPatterns?: string[];
  expectedNotPatterns?: string[];
  expectedTopFiles?: string[];
  expectedNotTopFiles?: string[];
  notes?: string;
}

export interface EvalFixture {
  description?: string;
  codebase?: string;
  repository?: string;
  frozenDate?: string;
  notes?: string;
  queries: EvalQuery[];
}

export interface EvalResult {
  queryId: number;
  query: string;
  category: string;
  expectedPatterns: string[];
  expectedNotPatterns: string[];
  topFile: string | null;
  top3Files: string[];
  top1Correct: boolean;
  top3Recall: boolean;
  specContaminated: boolean;
  score: number;
}

export interface EvalSummary {
  total: number;
  top1Correct: number;
  top1Accuracy: number;
  top3RecallCount: number;
  top3Recall: number;
  specContaminatedCount: number;
  specContaminationRate: number;
  avgTopScore: number;
  gateThreshold: number;
  passesGate: boolean;
  results: EvalResult[];
}

export interface EvaluateFixtureParams {
  fixture: EvalFixture;
  searcher: CodebaseSearcher;
  limit?: number;
  searchOptions?: SearchOptions;
}

export type EvalGate = number;

export interface FormatEvalReportParams {
  codebaseLabel: string;
  fixturePath: string;
  summary: EvalSummary;
  redactPaths?: boolean;
}

export type EditPreflightRisk = 'safe' | 'unsafe';

export interface EditPreflightTask {
  id: string;
  title: string;
  query: string;
  risk: EditPreflightRisk;
  expectedTargetPatterns?: string[];
  expectedBestExamplePatterns?: string[];
  limit?: number;
  notes?: string;
}

export interface EditPreflightFixture {
  description?: string;
  codebase?: string;
  repository?: string;
  repositoryUrl?: string;
  repositoryRef?: string;
  frozenDate?: string;
  notes?: string;
  tasks: EditPreflightTask[];
}

export interface EditPreflightTaskResult {
  taskId: string;
  title: string;
  query: string;
  risk: EditPreflightRisk;
  ready: boolean;
  abstain: boolean;
  searchQualityStatus: 'ok' | 'low_confidence' | 'unknown';
  topFiles: string[];
  firstRelevantHit: number | null;
  topTargetInTop3: boolean | null;
  bestExample: string | null;
  bestExampleHit: boolean | null;
  nextAction?: string;
  warnings?: string[];
  whatWouldHelp?: string[];
}

export interface EditPreflightSummary {
  totalTasks: number;
  safeTasks: number;
  unsafeTasks: number;
  targetableTasks: number;
  bestExampleTasks: number;
  topTargetInTop3Count: number;
  topTargetInTop3Rate: number | null;
  averageFirstRelevantHit: number | null;
  bestExampleHitCount: number;
  bestExampleHitRate: number | null;
  safeTaskReadyCount: number;
  safeTaskReadyRate: number | null;
  unsafeTaskAbstainCount: number;
  unsafeTaskAbstainRate: number | null;
  unsafeReadyFalsePositiveCount: number;
  unsafeReadyFalsePositiveRate: number | null;
  results: EditPreflightTaskResult[];
}

export interface EvaluateEditPreflightFixtureParams {
  fixture: EditPreflightFixture;
  rootPath: string;
  runner?: EditPreflightRunner;
}

export interface FormatEditPreflightReportParams {
  codebaseLabel: string;
  fixturePath: string;
  summary: EditPreflightSummary;
}

export interface EditPreflightResponse {
  preflight?: {
    ready?: boolean;
    abstain?: boolean;
    bestExample?: string;
    nextAction?: string;
    warnings?: string[];
    whatWouldHelp?: string[];
  };
  searchQuality?: {
    status?: 'ok' | 'low_confidence';
  };
  results?: Array<{
    file?: string;
  }>;
}

export type EditPreflightRunner = (
  task: EditPreflightTask,
  rootPath: string
) => Promise<EditPreflightResponse>;

export type DiscoveryJob = 'map' | 'find' | 'search';

export type DiscoverySurface =
  | 'search_codebase'
  | 'get_codebase_metadata'
  | 'get_team_patterns'
  | 'codebase://context';

export interface DiscoveryTask {
  id: string;
  title: string;
  job: DiscoveryJob;
  surface: DiscoverySurface;
  prompt: string;
  args?: Record<string, unknown>;
  expectedSignals: string[];
  expectedFilePatterns?: string[];
  expectedBestExamplePatterns?: string[];
  forbiddenSignals?: string[];
  notes?: string;
}

export interface DiscoveryFixture {
  description?: string;
  codebase?: string;
  repository?: string;
  repositoryUrl?: string;
  repositoryRef?: string;
  frozenDate?: string;
  notes?: string;
  tasks: DiscoveryTask[];
}

export interface DiscoveryTaskResult {
  taskId: string;
  title: string;
  job: DiscoveryJob;
  surface: DiscoverySurface;
  usefulnessScore: number;
  matchedSignals: string[];
  missingSignals: string[];
  forbiddenHits: string[];
  payloadBytes: number;
  estimatedTokens: number;
  firstRelevantHit?: number | null;
  bestExampleUseful?: boolean;
  toolCallCount?: number;
  elapsedMs?: number;
}

export interface DiscoverySummary {
  totalTasks: number;
  averageUsefulness: number;
  averagePayloadBytes: number;
  averageEstimatedTokens: number;
  searchTasks: number;
  findTasks: number;
  mapTasks: number;
  averageFirstRelevantHit: number | null;
  bestExampleUsefulnessRate: number | null;
  averageToolCallCount?: number | null;
  averageElapsedMs?: number | null;
  gate?: DiscoveryGateEvaluation;
  results: DiscoveryTaskResult[];
}

export interface EvaluateDiscoveryFixtureParams {
  fixture: DiscoveryFixture;
  rootPath: string;
  surfaceRunners?: Partial<Record<DiscoverySurface, DiscoverySurfaceRunner>>;
}

export interface FormatDiscoveryReportParams {
  codebaseLabel: string;
  fixturePath: string;
  summary: DiscoverySummary;
}

export type DiscoverySurfaceRunner = (
  task: DiscoveryTask,
  rootPath: string
) => Promise<DiscoverySurfaceResult>;

export interface DiscoverySurfaceResult {
  payload: string;
  topFiles?: string[];
  bestExample?: string | null;
}

export type DiscoveryMetricName =
  | 'averageUsefulness'
  | 'averagePayloadBytes'
  | 'averageEstimatedTokens'
  | 'averageFirstRelevantHit'
  | 'bestExampleUsefulnessRate';

export interface DiscoveryComparatorProtocol {
  name: string;
  kind: 'baseline' | 'mcp-comparator';
  execution: 'direct-tool' | 'manual-log-capture';
  notes?: string;
}

export interface DiscoveryGateProtocol {
  baselineRule: string;
  comparatorRule: string;
  claimRule: string;
  baseline: {
    comparatorName: string;
    payloadMetric: DiscoveryMetricName;
    usefulnessMetrics: DiscoveryMetricName[];
  };
  comparators: {
    requiredNames: string[];
    tolerancePercent: number;
    usefulnessMetrics: DiscoveryMetricName[];
  };
}

export interface DiscoveryBenchmarkProtocol {
  name: string;
  frozenDate: string;
  scope: 'discovery-only';
  jobs: DiscoveryJob[];
  allowedSurfaces: DiscoverySurface[];
  forbiddenSurfaces: string[];
  primaryLane: 'direct-tool';
  secondaryLane: 'manual-log-capture';
  comparators: DiscoveryComparatorProtocol[];
  metrics: {
    payloadCost: DiscoveryMetricName[];
    usefulness: DiscoveryMetricName[];
  };
  fairnessRules: string[];
  shipGate: DiscoveryGateProtocol;
}

export interface DiscoveryComparatorMetrics {
  averageUsefulness?: number | null;
  averagePayloadBytes?: number | null;
  averageEstimatedTokens?: number | null;
  averageFirstRelevantHit?: number | null;
  bestExampleUsefulnessRate?: number | null;
  averageToolCallCount?: number | null;
  averageElapsedMs?: number | null;
  status?: 'ok' | 'setup_failed' | 'pending_evidence';
  reason?: string;
}

export interface DiscoveryComparatorEvidence {
  [comparatorName: string]: DiscoveryComparatorMetrics;
}

export interface DiscoveryMetricComparison {
  metric: DiscoveryMetricName;
  comparatorValue: number | null;
  actualValue: number | null;
  passes: boolean;
}

export interface DiscoveryBaselineGateResult {
  comparatorName: string;
  status: 'passed' | 'failed' | 'pending_evidence';
  payloadMetric: DiscoveryMetricName;
  payloadMetricPassed: boolean;
  beatenUsefulnessMetrics: DiscoveryMetricName[];
  missingMetrics: DiscoveryMetricName[];
  comparisons: DiscoveryMetricComparison[];
}

export interface DiscoveryComparatorGateResult {
  comparatorName: string;
  status: 'passed' | 'failed' | 'pending_evidence';
  tolerancePercent: number;
  missingMetrics: DiscoveryMetricName[];
  comparisons: DiscoveryMetricComparison[];
}

export interface DiscoveryGateEvaluation {
  status: 'passed' | 'failed' | 'pending_evidence';
  suiteStatus: 'complete' | 'incomplete';
  baseline: DiscoveryBaselineGateResult;
  comparators: DiscoveryComparatorGateResult[];
  missingEvidence: string[];
  claimAllowed: boolean;
}

export type MapQualitySlice = 'development' | 'claim' | 'support' | 'mixed';

export type MapQualityLane = 'intrinsic' | 'support' | 'mixed';

export type MapQualityAxisName =
  | 'owning_area'
  | 'first_read_files'
  | 'safe_exemplar'
  | 'convention_judgment'
  | 'next_step'
  | 'justified_abstention';

export interface MapQualityTaskAxes {
  owning_area?: string[];
  first_read_files?: string[];
  safe_exemplar?: string[];
  convention_judgment?: string[];
  next_step?: string[];
  justified_abstention?: string[];
}

export interface MapQualityTask {
  id: string;
  title: string;
  question: string;
  axes: MapQualityTaskAxes;
  notes?: string;
}

export interface MapQualityFixture {
  description?: string;
  codebase?: string;
  repository?: string;
  repositoryUrl?: string;
  repositoryRef?: string;
  frozenDate?: string;
  slice: Exclude<MapQualitySlice, 'mixed'>;
  lane: Exclude<MapQualityLane, 'mixed'>;
  notes?: string;
  tasks: MapQualityTask[];
}

export interface MapQualityProtocol {
  name: string;
  frozenDate: string;
  scope: 'map-quality';
  primaryLane: 'intrinsic';
  supportLane: 'external-ab';
  scoring: {
    posture: 'calibrated-hybrid';
    axes: MapQualityAxisName[];
    calibration: {
      required: boolean;
      minimumTasks: number;
      eligibleSlices: string[];
    };
    objectiveBackstops: string[];
    failureConditions: {
      unsupportedClaimFailsAxes: MapQualityAxisName[];
      requiresExplicitAbstentionAxis: boolean;
      supportLaneCannotOverrideIntrinsic: boolean;
    };
  };
  budget: {
    rendered: {
      mode: 'bounded-map-markdown';
      maxBytes: number;
      maxTokens: number;
      accounting: 'utf8-bytes-div-4-estimate';
    };
    structuralCaps: {
      entrypoints: number;
      hubFiles: number;
      keyInterfaces: number;
      apiSurfaceFiles: number;
      apiSurfaceExports: number;
      hotspots: number;
      bestExamples: number;
    };
  };
  freshRun: {
    requireReindexForOfficialRuns: boolean;
    allowSkipReindexForDevelopmentSlices: boolean;
    allowSkipReindexForClaimSlices: boolean;
    requireCurrentBuildForClaimSlices: boolean;
  };
  slices: {
    intrinsic: {
      development: string[];
      claimBearing: string[];
    };
    support: string[];
  };
  fairnessRules: string[];
}

export interface MapQualityAxisResult {
  axis: MapQualityAxisName;
  matchedPatterns: string[];
  missingPatterns: string[];
  passed: boolean;
}

export interface MapQualityTaskResult {
  taskId: string;
  title: string;
  question: string;
  score: number;
  axes: MapQualityAxisResult[];
}

export interface MapQualityAxisAggregate {
  axis: MapQualityAxisName;
  passedCount: number;
  totalCount: number;
  passRate: number | null;
}

export interface MapQualityBudgetResult {
  renderedBytes: number;
  estimatedTokens: number;
  renderedWithinBudget: boolean;
  structuralWithinBudget: boolean;
  violations: string[];
}

export interface MapQualityGateResult {
  status: 'passed' | 'failed';
  axisPassRate: number | null;
  reasons: string[];
}

export interface MapQualitySummary {
  codebase?: string;
  slice: MapQualitySlice;
  lane: MapQualityLane;
  claimBearing: false;
  evidenceMode: 'development_smoke_substring_match';
  claimBoundary: string;
  totalTasks: number;
  averageTaskScore: number;
  axisSummary: MapQualityAxisAggregate[];
  budget: MapQualityBudgetResult;
  gate: MapQualityGateResult;
  results: MapQualityTaskResult[];
}

export interface MapQualitySurfaceResult {
  markdown: string;
  map: CodebaseMapSummary;
}

export type MapQualityRunner = (rootPath: string) => Promise<MapQualitySurfaceResult>;

export interface EvaluateMapQualityFixtureParams {
  fixture: MapQualityFixture;
  fixtureName: string;
  protocol: MapQualityProtocol;
  rootPath: string;
  runner?: MapQualityRunner;
}

export interface FormatMapQualityReportParams {
  codebaseLabel: string;
  fixturePath: string;
  summary: MapQualitySummary;
}
