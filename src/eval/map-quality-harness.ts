import { buildCodebaseMap, renderMapMarkdown } from '../core/codebase-map.js';
import { countUtf8Bytes, estimateTokenCountFromBytes } from './harness.js';
import { createProjectState } from '../project-state.js';
import type {
  EvaluateMapQualityFixtureParams,
  FormatMapQualityReportParams,
  MapQualityAxisAggregate,
  MapQualityAxisName,
  MapQualityAxisResult,
  MapQualityBudgetResult,
  MapQualityFixture,
  MapQualityGateResult,
  MapQualityProtocol,
  MapQualityRunner,
  MapQualitySummary,
  MapQualitySurfaceResult,
  MapQualityTask,
  MapQualityTaskAxes,
  MapQualityTaskResult
} from './types.js';

const MAP_QUALITY_AXES: MapQualityAxisName[] = [
  'owning_area',
  'first_read_files',
  'safe_exemplar',
  'convention_judgment',
  'next_step',
  'justified_abstention'
];

const MAP_QUALITY_CLAIM_BOUNDARY =
  'Map-quality substring scoring is development smoke evidence only, not claim-bearing benchmark proof.';

interface MapQualitySources {
  owning_area: string[];
  first_read_files: string[];
  safe_exemplar: string[];
  convention_judgment: string[];
  next_step: string[];
  justified_abstention: string[];
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\\/g, '/');
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values.filter((value) => value.length > 0)));
}

function getAxisPatterns(axes: MapQualityTaskAxes, axis: MapQualityAxisName): string[] {
  switch (axis) {
    case 'owning_area':
      return axes.owning_area ?? [];
    case 'first_read_files':
      return axes.first_read_files ?? [];
    case 'safe_exemplar':
      return axes.safe_exemplar ?? [];
    case 'convention_judgment':
      return axes.convention_judgment ?? [];
    case 'next_step':
      return axes.next_step ?? [];
    case 'justified_abstention':
      return axes.justified_abstention ?? [];
  }
}

function createAxisSources(surface: MapQualitySurfaceResult): MapQualitySources {
  const fileCandidates = unique([
    ...surface.map.architecture.entrypoints,
    ...surface.map.architecture.hubFiles,
    ...surface.map.architecture.keyInterfaces.map((entry) => entry.file),
    ...surface.map.architecture.apiSurface.map((entry) => entry.file),
    ...surface.map.architecture.hotspots.map((entry) => entry.file),
    ...surface.map.bestExamples.map((entry) => entry.file)
  ]);
  const layerCandidates = surface.map.architecture.layers.flatMap((layer) =>
    [layer.name, layer.hubFile ?? '', ...(layer.hubExports ?? [])].filter(Boolean)
  );
  const conventionCandidates = surface.map.activePatterns.flatMap((pattern) => [
    pattern.name,
    pattern.adoption,
    pattern.trend
  ]);
  const nextStepCandidates = surface.map.suggestedNextCalls.map((call) => {
    const args = JSON.stringify(call.args ?? {});
    return `${call.tool} ${args} ${call.why}`;
  });
  const exampleCandidates = surface.map.bestExamples.map((entry) => entry.file);

  return {
    owning_area: [surface.markdown, ...layerCandidates, ...fileCandidates],
    first_read_files: fileCandidates,
    safe_exemplar: exampleCandidates,
    convention_judgment: [surface.markdown, ...conventionCandidates],
    next_step: nextStepCandidates,
    justified_abstention: [surface.markdown, ...nextStepCandidates]
  };
}

function evaluateAxis(
  axis: MapQualityAxisName,
  patterns: string[],
  sources: MapQualitySources
): MapQualityAxisResult | null {
  if (patterns.length === 0) {
    return null;
  }

  const normalizedSource = sources[axis].map(normalizeText);
  const matchedPatterns = patterns.filter((pattern) =>
    normalizedSource.some((source) => source.includes(normalizeText(pattern)))
  );
  const missingPatterns = patterns.filter((pattern) => !matchedPatterns.includes(pattern));

  return {
    axis,
    matchedPatterns,
    missingPatterns,
    passed: missingPatterns.length === 0
  };
}

function evaluateTask(task: MapQualityTask, sources: MapQualitySources): MapQualityTaskResult {
  const axes = MAP_QUALITY_AXES.flatMap((axis) => {
    const axisResult = evaluateAxis(axis, getAxisPatterns(task.axes, axis), sources);
    return axisResult === null ? [] : [axisResult];
  });
  const passedAxes = axes.filter((axis) => axis.passed).length;
  const score = axes.length > 0 ? passedAxes / axes.length : 0;

  return {
    taskId: task.id,
    title: task.title,
    question: task.question,
    score,
    axes
  };
}

function summarizeAxes(results: MapQualityTaskResult[]): MapQualityAxisAggregate[] {
  return MAP_QUALITY_AXES.map((axis) => {
    const matchingAxes = results
      .flatMap((result) => result.axes)
      .filter((result) => result.axis === axis);
    const passedCount = matchingAxes.filter((result) => result.passed).length;
    const totalCount = matchingAxes.length;

    return {
      axis,
      passedCount,
      totalCount,
      passRate: totalCount > 0 ? passedCount / totalCount : null
    };
  });
}

function evaluateBudget(
  surface: MapQualitySurfaceResult,
  protocol: MapQualityProtocol
): MapQualityBudgetResult {
  const renderedBytes = countUtf8Bytes(surface.markdown);
  const estimatedTokens = estimateTokenCountFromBytes(renderedBytes);
  const violations: string[] = [];

  if (renderedBytes > protocol.budget.rendered.maxBytes) {
    violations.push(`rendered bytes ${renderedBytes} exceed ${protocol.budget.rendered.maxBytes}`);
  }
  if (estimatedTokens > protocol.budget.rendered.maxTokens) {
    violations.push(
      `estimated tokens ${estimatedTokens} exceed ${protocol.budget.rendered.maxTokens}`
    );
  }
  if (surface.map.architecture.entrypoints.length > protocol.budget.structuralCaps.entrypoints) {
    violations.push('entrypoints exceed frozen structural cap');
  }
  if (surface.map.architecture.hubFiles.length > protocol.budget.structuralCaps.hubFiles) {
    violations.push('hub files exceed frozen structural cap');
  }
  if (
    surface.map.architecture.keyInterfaces.length > protocol.budget.structuralCaps.keyInterfaces
  ) {
    violations.push('key interfaces exceed frozen structural cap');
  }
  if (surface.map.architecture.apiSurface.length > protocol.budget.structuralCaps.apiSurfaceFiles) {
    violations.push('api surface files exceed frozen structural cap');
  }
  if (
    surface.map.architecture.apiSurface.some(
      (entry) => entry.exports.length > protocol.budget.structuralCaps.apiSurfaceExports
    )
  ) {
    violations.push('api surface exports exceed frozen per-file structural cap');
  }
  if (surface.map.architecture.hotspots.length > protocol.budget.structuralCaps.hotspots) {
    violations.push('hotspots exceed frozen structural cap');
  }
  if (surface.map.bestExamples.length > protocol.budget.structuralCaps.bestExamples) {
    violations.push('best examples exceed frozen structural cap');
  }

  const renderedWithinBudget =
    renderedBytes <= protocol.budget.rendered.maxBytes &&
    estimatedTokens <= protocol.budget.rendered.maxTokens;
  const structuralWithinBudget = !violations.some((violation) =>
    violation.includes('structural cap')
  );

  return {
    renderedBytes,
    estimatedTokens,
    renderedWithinBudget,
    structuralWithinBudget,
    violations
  };
}

function getFixtureMembership(protocol: MapQualityProtocol, fixture: MapQualityFixture): string[] {
  if (fixture.lane === 'support') {
    return protocol.slices.support;
  }
  if (fixture.slice === 'development') {
    return protocol.slices.intrinsic.development;
  }
  if (fixture.slice === 'claim') {
    return protocol.slices.intrinsic.claimBearing;
  }
  return [];
}

function validateProtocolFixturePair(
  protocol: MapQualityProtocol,
  fixture: MapQualityFixture,
  fixtureName: string
): string[] {
  const errors: string[] = [];
  const declaredAxes = new Set(protocol.scoring.axes);

  if (protocol.scope !== 'map-quality') {
    errors.push('protocol scope must be map-quality');
  }
  if (fixture.lane === 'support' && fixture.slice !== 'support') {
    errors.push('support lane fixtures must use support slice');
  }
  if (fixture.lane === 'intrinsic' && fixture.slice === 'support') {
    errors.push('support slice cannot run in intrinsic lane');
  }
  if (!getFixtureMembership(protocol, fixture).includes(fixtureName)) {
    errors.push(
      `fixture ${fixtureName} is not listed in protocol slices for ${fixture.lane}/${fixture.slice}`
    );
  }
  for (const task of fixture.tasks) {
    const axes = Object.keys(task.axes) as MapQualityAxisName[];
    if (axes.length === 0) {
      errors.push(`task ${task.id} has no scoring axes`);
    }
    for (const axis of axes) {
      if (!declaredAxes.has(axis)) {
        errors.push(`task ${task.id} uses undeclared axis ${axis}`);
      }
    }
  }
  return unique(errors);
}

function evaluateGate(
  budget: MapQualityBudgetResult,
  results: MapQualityTaskResult[],
  validationErrors: string[]
): MapQualityGateResult {
  const reasons = [...validationErrors, ...budget.violations];
  const axes = results.flatMap((result) => result.axes);
  const passedAxes = axes.filter((axis) => axis.passed).length;
  const axisPassRate = axes.length > 0 ? passedAxes / axes.length : null;

  if (!budget.renderedWithinBudget) {
    reasons.push('rendered budget gate failed');
  }
  if (!budget.structuralWithinBudget) {
    reasons.push('structural cap gate failed');
  }
  if (axisPassRate === null) {
    reasons.push('no scored axes');
  } else if (axisPassRate < 1) {
    reasons.push(`axis pass rate ${(axisPassRate * 100).toFixed(0)}% below required 100%`);
  }

  const uniqueReasons = unique(reasons);
  return {
    status: uniqueReasons.length === 0 ? 'passed' : 'failed',
    axisPassRate,
    reasons: uniqueReasons
  };
}

async function runBoundedMap(rootPath: string): Promise<MapQualitySurfaceResult> {
  const project = createProjectState(rootPath);
  const map = await buildCodebaseMap(project, { mode: 'bounded' });
  return {
    map,
    markdown: renderMapMarkdown(map)
  };
}

export async function evaluateMapQualityFixture({
  fixture,
  fixtureName,
  protocol,
  rootPath,
  runner
}: EvaluateMapQualityFixtureParams): Promise<MapQualitySummary> {
  const activeRunner: MapQualityRunner = runner ?? runBoundedMap;
  const validationErrors = validateProtocolFixturePair(protocol, fixture, fixtureName);
  const surface = await activeRunner(rootPath);
  const sources = createAxisSources(surface);
  const results = fixture.tasks.map((task) => evaluateTask(task, sources));
  const totalTasks = results.length;
  const averageTaskScore =
    totalTasks > 0 ? results.reduce((sum, result) => sum + result.score, 0) / totalTasks : 0;
  const budget = evaluateBudget(surface, protocol);

  return {
    codebase: fixture.codebase,
    slice: fixture.slice,
    lane: fixture.lane,
    claimBearing: false,
    evidenceMode: 'development_smoke_substring_match',
    claimBoundary: MAP_QUALITY_CLAIM_BOUNDARY,
    totalTasks,
    averageTaskScore,
    axisSummary: summarizeAxes(results),
    budget,
    gate: evaluateGate(budget, results, validationErrors),
    results
  };
}

export function combineMapQualitySummaries(summaries: MapQualitySummary[]): MapQualitySummary {
  const intrinsicSummaries = summaries.filter((summary) => summary.lane === 'intrinsic');
  const supportOnly = intrinsicSummaries.length === 0;
  const gateSummaries = supportOnly ? summaries : intrinsicSummaries;
  const results = gateSummaries.flatMap((summary) => summary.results);
  const totalTasks = results.length;
  const averageTaskScore =
    totalTasks > 0 ? results.reduce((sum, result) => sum + result.score, 0) / totalTasks : 0;
  const budgetViolations = unique(gateSummaries.flatMap((summary) => summary.budget.violations));
  const budget: MapQualityBudgetResult = {
    renderedBytes: Math.max(...gateSummaries.map((summary) => summary.budget.renderedBytes), 0),
    estimatedTokens: Math.max(...gateSummaries.map((summary) => summary.budget.estimatedTokens), 0),
    renderedWithinBudget: gateSummaries.every((summary) => summary.budget.renderedWithinBudget),
    structuralWithinBudget: gateSummaries.every((summary) => summary.budget.structuralWithinBudget),
    violations: budgetViolations
  };
  const gateReasons = unique(gateSummaries.flatMap((summary) => summary.gate.reasons));
  if (supportOnly) {
    gateReasons.push('support-only map-quality runs cannot satisfy the intrinsic gate');
  }
  const gate = evaluateGate(budget, results, gateReasons);

  return {
    codebase: 'combined-suite',
    slice: 'mixed',
    lane: 'mixed',
    claimBearing: false,
    evidenceMode: 'development_smoke_substring_match',
    claimBoundary: MAP_QUALITY_CLAIM_BOUNDARY,
    totalTasks,
    averageTaskScore,
    axisSummary: summarizeAxes(results),
    budget,
    gate,
    results
  };
}

export function formatMapQualityReport({
  codebaseLabel,
  fixturePath,
  summary
}: FormatMapQualityReportParams): string {
  const lines: string[] = [];
  lines.push(`\n=== Map Quality Eval Report: ${codebaseLabel} ===`);
  lines.push(`Fixture: ${fixturePath}`);
  lines.push(`Slice: ${summary.slice}`);
  lines.push(`Lane: ${summary.lane}`);
  lines.push(`Claim boundary: ${summary.claimBoundary}`);
  lines.push(`Tasks: ${summary.totalTasks}`);
  lines.push(`Average task score: ${(summary.averageTaskScore * 100).toFixed(0)}%`);
  lines.push(`Gate: ${summary.gate.status}`);
  lines.push(
    `Axis pass rate: ${
      summary.gate.axisPassRate === null
        ? 'n/a'
        : `${(summary.gate.axisPassRate * 100).toFixed(0)}%`
    }`
  );
  lines.push(
    `Rendered budget: ${summary.budget.renderedBytes} bytes / ${summary.budget.estimatedTokens} tok (${summary.budget.renderedWithinBudget ? 'within' : 'over'} ceiling)`
  );
  lines.push(
    `Structural caps: ${summary.budget.structuralWithinBudget ? 'within frozen caps' : 'violated'}`
  );
  for (const axis of summary.axisSummary) {
    lines.push(
      `Axis ${axis.axis}: ${
        axis.passRate === null
          ? 'n/a'
          : `${axis.passedCount}/${axis.totalCount} (${(axis.passRate * 100).toFixed(0)}%)`
      }`
    );
  }
  if (summary.budget.violations.length > 0) {
    lines.push(`Budget violations: ${summary.budget.violations.join('; ')}`);
  }
  if (summary.gate.reasons.length > 0) {
    lines.push(`Gate failures: ${summary.gate.reasons.join('; ')}`);
  }
  lines.push('');
  lines.push('Task results:');
  for (const result of summary.results) {
    lines.push(`- ${result.taskId} score ${(result.score * 100).toFixed(0)}%`);
  }
  lines.push('=================================');
  return lines.join('\n');
}
