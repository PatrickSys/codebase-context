import { withAvailableIndexSnapshot } from './index-generation.js';
import { resolveProjectPaths } from '../project-state.js';
/**
 * Codebase map builder and renderers.
 *
 * `buildCodebaseMap` produces a typed `CodebaseMapSummary` from index artifacts.
 * `renderMapMarkdown` renders it to pipeable markdown (CLI default / MCP).
 * `renderMapPretty` renders it to a terminal-friendly box layout.
 *
 * All ordering is deterministic: sort by count DESC, then alphabetically for ties.
 */

import { promises as fs } from 'fs';
import path from 'path';
import type { ProjectState } from '../project-state.js';
import type {
  CodebaseMapSummary,
  CodebaseMapLayer,
  CodebaseMapPattern,
  CodebaseMapExample,
  CodebaseMapNextCall,
  CodebaseMapKeyInterface,
  CodebaseMapApiSurface,
  CodebaseMapHotspot,
  IntelligenceData,
  IntelligenceGoldenFile,
  PatternsData,
  CodeChunk
} from '../types/index.js';
import {
  EXCLUDED_DIRECTORY_NAMES,
  RELATIONSHIPS_FILENAME,
  KEYWORD_INDEX_FILENAME
} from '../constants/codebase-context.js';

// ---------------------------------------------------------------------------
// Internal types for relationships.json
// ---------------------------------------------------------------------------

interface RelationshipsGraph {
  imports?: Record<string, string[]>;
  importedBy?: Record<string, string[]>;
  exports?: Record<string, Array<{ name: string; type: string }>>;
  stats?: {
    files?: number;
    edges?: number;
    avgDependencies?: number;
  };
}

interface RelationshipsData {
  graph?: RelationshipsGraph;
  stats?: {
    files?: number;
    edges?: number;
    avgDependencies?: number;
  };
}

type CategorizedPattern = CodebaseMapPattern & { category: string };

type CodebaseMapMode = 'bounded' | 'full';

type BuildCodebaseMapOptions = {
  mode?: CodebaseMapMode;
};

const BOUNDED_SECTION_LIMITS = {
  entrypoints: 8,
  hubFiles: 5,
  keyInterfaces: 8,
  apiSurfaceFiles: 8,
  apiSurfaceExports: 3,
  hotspots: 5,
  bestExamples: 3
} as const;

const MAP_EXCLUDED_PATH_PATTERNS = [
  /(?:^|\/)(?:tests?|__tests__|specs?|__specs__)(?:\/|$)/i,
  /\.(?:test|spec)\.[^/]+$/i,
  /(?:^|\/)(?:fixtures?|__fixtures__)(?:\/|$)/i,
  /(?:^|\/)(?:generated|__generated__)(?:\/|$)/i,
  /(?:^|\/)[^/]*\.(?:generated|gen|min)\.[^/]+$/i,
  /(?:^|\/)raw(?:\/|$)/i,
  /(?:^|\/)live-from-ai(?:\/|$)/i,
  /[^/]+-(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{6,}\.(?:js|css|mjs|cjs)$/i,
  /\.snap$/i
] as const;

const MAP_EXCLUDED_DIRECTORY_NAMES = new Set(
  [...EXCLUDED_DIRECTORY_NAMES, '__fixtures__', '__generated__', 'fixtures', 'generated'].map(
    (segment) => segment.toLowerCase()
  )
);

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * Build a `CodebaseMapSummary` from the project's index artifacts.
 * Reads `intelligence.json`, `relationships.json`, and `index.json` from project paths.
 * Degrades gracefully when artifacts are missing.
 */
export async function buildCodebaseMap(
  project: ProjectState,
  options: BuildCodebaseMapOptions = {}
): Promise<CodebaseMapSummary> {
  if (project.startupReconciliationPending) {
    throw new Error(
      project.indexState.error ?? 'Checking the stored index against current sources.'
    );
  }
  return withAvailableIndexSnapshot(project.rootPath, async () =>
    buildPinnedCodebaseMap(
      { ...project, paths: await resolveProjectPaths(project.rootPath) },
      options
    )
  );
}

async function buildPinnedCodebaseMap(
  project: ProjectState,
  options: BuildCodebaseMapOptions
): Promise<CodebaseMapSummary> {
  const mode = options.mode ?? 'bounded';
  const projectName = path.basename(project.rootPath);

  // Read intelligence.json
  let intelligence: IntelligenceData = {};
  try {
    const raw = await fs.readFile(project.paths.intelligence, 'utf-8');
    intelligence = JSON.parse(raw) as IntelligenceData;
  } catch {
    // Degrade gracefully
  }

  // Read relationships.json
  const relPath = path.join(path.dirname(project.paths.intelligence), RELATIONSHIPS_FILENAME);
  let relationships: RelationshipsData = {};
  try {
    const raw = await fs.readFile(relPath, 'utf-8');
    relationships = JSON.parse(raw) as RelationshipsData;
  } catch {
    // Degrade gracefully
  }

  // Read index.json (keyword index — contains CodeChunk[] with ChunkMetadata)
  const idxPath = path.join(path.dirname(project.paths.intelligence), KEYWORD_INDEX_FILENAME);
  let chunks: CodeChunk[] = [];
  try {
    const raw = await fs.readFile(idxPath, 'utf-8');
    const parsed = JSON.parse(raw) as { chunks?: unknown };
    if (parsed && Array.isArray(parsed.chunks)) chunks = parsed.chunks as CodeChunk[];
  } catch {
    // Degrade gracefully
  }

  const graph = relationships.graph ?? {};
  const graphImports = filterAdjacencyGraph(graph.imports ?? {}, mode);
  const graphImportedBy = filterAdjacencyGraph(graph.importedBy ?? {}, mode);
  const graphExports = filterExportGraph(graph.exports ?? {}, mode);
  const filteredChunks = chunks.filter((chunk) => isMapEligiblePath(chunk.relativePath, mode));
  // relationships.json has stats at top level OR inside graph
  const statsSource =
    relationships.stats ??
    (graph as RelationshipsGraph & { stats?: RelationshipsData['stats'] }).stats ??
    {};

  // --- Architecture layers ---
  const layerCounts = new Map<string, number>();
  for (const file of Object.keys(graphImports)) {
    const segment = file.split('/')[0] ?? file;
    layerCounts.set(segment, (layerCounts.get(segment) ?? 0) + 1);
  }
  // Files in importedBy that aren't in imports
  for (const file of Object.keys(graphImportedBy)) {
    const segment = file.split('/')[0] ?? file;
    if (!graphImports[file]) {
      layerCounts.set(segment, (layerCounts.get(segment) ?? 0) + 1);
    }
  }
  const rawLayers: CodebaseMapLayer[] = sortByCountThenAlpha(
    Array.from(layerCounts.entries()).map(([name, fileCount]) => ({ name, fileCount })),
    (l) => l.fileCount,
    (l) => l.name
  );
  const layers = enrichLayers(rawLayers, graphImportedBy, graphExports);

  // --- Entrypoints ---
  const entrypoints: string[] = [];
  for (const [file, imports] of Object.entries(graphImports)) {
    if (imports.length === 0) continue; // no imports — not an entrypoint
    if (!isMapEligiblePath(file, mode)) continue;
    const importers = graphImportedBy[file];
    if (!importers || importers.length === 0) {
      entrypoints.push(file);
    }
  }
  entrypoints.sort();
  const boundedEntrypoints = maybeLimit(entrypoints, BOUNDED_SECTION_LIMITS.entrypoints, mode);

  // --- Hub files ---
  const importedByCounts: Array<{ file: string; count: number }> = Object.entries(
    graphImportedBy
  ).map(([file, importers]) => ({ file, count: importers.length }));
  const hubFiles: string[] = sortByCountThenAlpha(
    importedByCounts.filter(({ file }) => isMapEligiblePath(file, mode)),
    (x) => x.count,
    (x) => x.file
  )
    .slice(0, mode === 'bounded' ? BOUNDED_SECTION_LIMITS.hubFiles : undefined)
    .map((x) => x.file);

  // --- Key interfaces ---
  const keyInterfaces = deriveKeyInterfaces(filteredChunks, graphImportedBy, mode);

  // --- API surface ---
  const apiSurface = deriveApiSurface(entrypoints, graphExports, mode);

  // --- Dependency hotspots ---
  const hotspots = deriveHotspots(graphImports, graphImportedBy, mode);

  // --- Active patterns ---
  const patterns: PatternsData = intelligence.patterns ?? {};
  const activePatterns: CategorizedPattern[] = [];
  for (const [category, entry] of Object.entries(patterns)) {
    const primary = entry.primary;
    if (!primary) continue;
    const adoptionPct = Number.parseInt(primary.frequency, 10);
    if (Number.isNaN(adoptionPct)) continue;
    activePatterns.push({
      category,
      name: primary.name,
      adoption: primary.frequency,
      trend: primary.trend ?? 'Stable'
    });
  }
  // Sort by adoption % descending, then name ascending
  activePatterns.sort((a, b) => {
    const aVal = Number.parseInt(a.adoption, 10);
    const bVal = Number.parseInt(b.adoption, 10);
    if (bVal !== aVal) return bVal - aVal;
    return a.name.localeCompare(b.name);
  });

  // --- Best examples ---
  const goldenFiles = (intelligence.goldenFiles ?? []).filter((gf) =>
    isMapEligiblePath(gf.file, mode)
  );
  const bestExamples: CodebaseMapExample[] = maybeLimit(
    goldenFiles,
    BOUNDED_SECTION_LIMITS.bestExamples,
    mode
  ).map((gf) => ({
    file: gf.file,
    score: gf.score,
    reason: exampleReason(gf, activePatterns)
  }));

  // --- Graph stats ---
  // Prefer recorded stats. When they are missing or say 0 files but the index
  // already has files, count those files so the map does not report an empty project.
  const countedFiles = new Set<string>([
    ...Object.keys(graph.imports ?? {}),
    ...Object.keys(graph.importedBy ?? {}),
    ...chunks.flatMap((chunk) =>
      typeof chunk.relativePath === 'string' && chunk.relativePath.length > 0
        ? [chunk.relativePath]
        : []
    )
  ]).size;
  const recordedFiles = statsSource.files ?? 0;
  const graphStats = {
    files: recordedFiles > 0 ? recordedFiles : countedFiles,
    edges: statsSource.edges ?? 0,
    avgDependencies: statsSource.avgDependencies ?? 0
  };

  // --- Suggested next calls ---
  const suggestedNextCalls = buildSuggestedNextCalls(
    project.indexState.status,
    activePatterns,
    bestExamples
  );

  return {
    project: projectName,
    architecture: {
      layers,
      entrypoints: boundedEntrypoints,
      hubFiles,
      keyInterfaces,
      apiSurface,
      hotspots
    },
    activePatterns: activePatterns.map(({ name, adoption, trend }) => ({ name, adoption, trend })),
    bestExamples,
    graphStats,
    suggestedNextCalls
  };
}

// ---------------------------------------------------------------------------
// Structural skeleton derivations
// ---------------------------------------------------------------------------

const SYMBOL_KINDS = new Set(['interface', 'class', 'type', 'enum']);

function buildSignatureHint(content: string): string {
  const lines = content
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const hint = lines.slice(0, 3).join('\n');
  const truncated = hint.length > 200 ? hint.slice(0, 197) + '...' : hint;
  return truncated.replace(/\s*\{$/, '').trim();
}

function deriveKeyInterfaces(
  chunks: CodeChunk[],
  graphImportedBy: Record<string, string[]>,
  mode: CodebaseMapMode
): CodebaseMapKeyInterface[] {
  const symbolChunks = chunks.filter(
    (c) => c.metadata?.symbolAware === true && SYMBOL_KINDS.has(c.metadata.symbolKind ?? '')
  );
  const scored = symbolChunks.flatMap((chunk) => {
    const { symbolName, symbolPath } = chunk.metadata;
    const name = symbolPath?.at(-1) ?? symbolName ?? path.basename(chunk.relativePath);
    // Only the header or first part of a partitioned symbol contains its declaration.
    if (
      symbolName?.startsWith(`${name}:`) &&
      !/^:(?:header(?::1)?|1)$/.test(symbolName.slice(name.length))
    ) {
      return [];
    }
    return [{ chunk, name, importerCount: graphImportedBy[chunk.relativePath]?.length ?? 0 }];
  });
  scored.sort((a, b) => {
    if (b.importerCount !== a.importerCount) return b.importerCount - a.importerCount;
    const lenDiff = a.chunk.content.length - b.chunk.content.length;
    if (lenDiff !== 0) return lenDiff;
    return a.chunk.relativePath.localeCompare(b.chunk.relativePath);
  });
  return maybeLimit(scored, BOUNDED_SECTION_LIMITS.keyInterfaces, mode).map(
    ({ chunk, name, importerCount }) => ({
      name,
      kind: chunk.metadata.symbolKind ?? 'unknown',
      file: chunk.relativePath,
      importerCount,
      signatureHint: buildSignatureHint(chunk.content)
    })
  );
}

function deriveApiSurface(
  entrypoints: string[],
  graphExports: Record<string, Array<{ name: string; type: string }>>,
  mode: CodebaseMapMode
): CodebaseMapApiSurface[] {
  const results: CodebaseMapApiSurface[] = [];
  for (const ep of entrypoints) {
    const exps = graphExports[ep];
    if (!exps || exps.length === 0) continue;
    const names = exps
      .map((e) => e.name)
      .filter((n) => n && n !== 'default')
      .slice(0, mode === 'bounded' ? BOUNDED_SECTION_LIMITS.apiSurfaceExports : undefined);
    if (names.length === 0) continue;
    results.push({ file: ep, exports: names });
  }
  return maybeLimit(results, BOUNDED_SECTION_LIMITS.apiSurfaceFiles, mode);
}

function deriveHotspots(
  graphImports: Record<string, string[]>,
  graphImportedBy: Record<string, string[]>,
  mode: CodebaseMapMode
): CodebaseMapHotspot[] {
  const allFiles = new Set([...Object.keys(graphImports), ...Object.keys(graphImportedBy)]);
  const hotspots: CodebaseMapHotspot[] = [];
  for (const file of allFiles) {
    const importerCount = graphImportedBy[file]?.length ?? 0;
    const importCount = graphImports[file]?.length ?? 0;
    const combined = importerCount + importCount;
    if (combined === 0) continue;
    hotspots.push({ file, importerCount, importCount, combined });
  }
  hotspots.sort((a, b) => {
    if (b.combined !== a.combined) return b.combined - a.combined;
    return a.file.localeCompare(b.file);
  });
  return maybeLimit(hotspots, BOUNDED_SECTION_LIMITS.hotspots, mode);
}

function enrichLayers(
  layers: CodebaseMapLayer[],
  graphImportedBy: Record<string, string[]>,
  graphExports: Record<string, Array<{ name: string; type: string }>>
): CodebaseMapLayer[] {
  return layers.map((layer) => {
    const bestFile = sortByCountThenAlpha(
      Object.entries(graphImportedBy)
        .filter(([file]) => file.split('/')[0] === layer.name)
        .map(([file, importers]) => ({ file, count: importers.length })),
      (entry) => entry.count,
      (entry) => entry.file
    )[0]?.file;
    if (!bestFile) return layer;
    const exps = graphExports[bestFile];
    const hubExports = exps
      ? exps
          .map((e) => e.name)
          .filter((n) => n && n !== 'default')
          .slice(0, 3)
      : [];
    return {
      ...layer,
      hubFile: bestFile,
      ...(hubExports.length > 0 ? { hubExports } : {})
    };
  });
}

// ---------------------------------------------------------------------------
// Suggested next calls
// ---------------------------------------------------------------------------

function exampleReason(file: IntelligenceGoldenFile, patterns: CategorizedPattern[]): string {
  const flags = file.patterns ?? {};
  const primary = patterns.find(({ category, name }) => flags[`${category}:${name}`] === true);
  if (primary) return primary.name;

  // A file can use only alternatives, including ones outside the top three.
  for (const [key, detected] of Object.entries(flags)) {
    const separator = key.indexOf(':');
    if (detected === true && separator > 0 && separator < key.length - 1) {
      return key.slice(separator + 1);
    }
  }
  return 'No pattern recorded';
}

function teamPatternCategory(category: string): string {
  switch (category) {
    case 'dependencyInjection':
      return 'di';
    case 'stateManagement':
      return 'state';
    case 'unitTestFramework':
    case 'e2eFramework':
    case 'testingFramework':
    case 'testMocking':
      return 'testing';
    default:
      return 'all';
  }
}

function buildSuggestedNextCalls(
  indexStatus: string,
  patterns: CategorizedPattern[],
  examples: CodebaseMapExample[]
): CodebaseMapNextCall[] {
  const calls: CodebaseMapNextCall[] = [];

  // Priority 1: stale index
  if (indexStatus !== 'ready' && indexStatus !== 'idle') {
    calls.push({ tool: 'refresh_index', why: 'Index is not ready' });
  }

  // Priority 2: split patterns (< 60% adoption)
  if (calls.length < 3) {
    const splitPattern = patterns.find((p) => Number.parseInt(p.adoption, 10) < 60);
    if (splitPattern) {
      calls.push({
        tool: 'get_team_patterns',
        args: { category: teamPatternCategory(splitPattern.category) },
        why: `Team is split on ${splitPattern.name}`
      });
    }
  }

  // Priority 3: golden files exist
  if (calls.length < 3 && examples.length > 0) {
    const topFile = examples[0].file;
    const query = path.basename(topFile, path.extname(topFile));
    calls.push({
      tool: 'search_codebase',
      args: { query },
      why: 'Explore the top-rated example'
    });
  }

  // Priority 4: fallback (always add if under cap)
  if (calls.length < 3) {
    calls.push({
      tool: 'search_codebase',
      args: { query: 'project architecture' },
      why: 'Explore the codebase'
    });
  }

  return calls.slice(0, 3);
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

/** Render a `CodebaseMapSummary` to pipeable markdown. */
export function renderMapMarkdown(map: CodebaseMapSummary): string {
  const lines: string[] = [];

  lines.push(`# Codebase Map — ${map.project}`);
  lines.push('');

  // Architecture layers
  lines.push('## Architecture Layers');
  lines.push('');
  if (map.architecture.layers.length === 0) {
    lines.push('_No index data available._');
  } else {
    for (const layer of map.architecture.layers) {
      let line = `- **${layer.name}** (${layer.fileCount} file${layer.fileCount === 1 ? '' : 's'})`;
      if (layer.hubFile) {
        const exStr =
          layer.hubExports && layer.hubExports.length > 0
            ? ` → ${layer.hubExports.join(', ')}`
            : '';
        line += ` — hub: \`${layer.hubFile}\`${exStr}`;
      }
      lines.push(line);
    }
  }
  lines.push('');

  // Entrypoints
  lines.push('## Entrypoints');
  lines.push('');
  if (map.architecture.entrypoints.length === 0) {
    lines.push('_None detected._');
  } else {
    for (const ep of map.architecture.entrypoints) {
      lines.push(`- \`${ep}\``);
    }
  }
  lines.push('');

  // Hub Files
  lines.push('## Hub Files');
  lines.push('');
  if (map.architecture.hubFiles.length === 0) {
    lines.push('_None detected._');
  } else {
    for (const hf of map.architecture.hubFiles) {
      lines.push(`- \`${hf}\``);
    }
  }
  lines.push('');

  // Key Interfaces
  lines.push('## Key Interfaces');
  lines.push('');
  if (map.architecture.keyInterfaces.length === 0) {
    lines.push('_None detected._');
  } else {
    for (const ki of map.architecture.keyInterfaces) {
      lines.push(
        `- **${ki.name}** \`${ki.kind}\` — \`${ki.file}\` (imported by ${ki.importerCount})`
      );
      if (ki.signatureHint) {
        lines.push('  ```');
        lines.push(`  ${ki.signatureHint.split('\n').join('\n  ')}`);
        lines.push('  ```');
      }
    }
  }
  lines.push('');

  // API Surface
  lines.push('## API Surface');
  lines.push('');
  if (map.architecture.apiSurface.length === 0) {
    lines.push('_None detected._');
  } else {
    for (const s of map.architecture.apiSurface) {
      lines.push(`- \`${s.file}\` — exports: ${s.exports.join(', ')}`);
    }
  }
  lines.push('');

  // Dependency Hotspots
  lines.push('## Dependency Hotspots');
  lines.push('');
  if (map.architecture.hotspots.length === 0) {
    lines.push('_None detected._');
  } else {
    for (const h of map.architecture.hotspots) {
      lines.push(
        `- \`${h.file}\` — imported by ${h.importerCount}, imports ${h.importCount} (combined: ${h.combined})`
      );
    }
  }
  lines.push('');

  // Patterns
  lines.push('## Active Patterns');
  lines.push('');
  if (map.activePatterns.length === 0) {
    lines.push('_No patterns detected._');
  } else {
    for (const p of map.activePatterns) {
      lines.push(`- **${p.name}**: ${p.adoption} (${p.trend})`);
    }
  }
  lines.push('');

  // Best examples
  lines.push('## Best Examples');
  lines.push('');
  if (map.bestExamples.length === 0) {
    lines.push('_No examples available._');
  } else {
    for (const ex of map.bestExamples) {
      lines.push(`- \`${ex.file}\` (score: ${ex.score.toFixed(2)}) — ${ex.reason}`);
    }
  }
  lines.push('');

  // Graph stats
  lines.push('## Graph Stats');
  lines.push('');
  lines.push(
    `Files: ${map.graphStats.files} | Edges: ${map.graphStats.edges} | Avg Dependencies: ${map.graphStats.avgDependencies}`
  );
  lines.push('');

  // Suggested next calls
  lines.push('## Suggested Next Calls');
  lines.push('');
  if (map.suggestedNextCalls.length === 0) {
    lines.push('_No suggestions._');
  } else {
    for (const call of map.suggestedNextCalls) {
      const argsStr = call.args
        ? ` ${Object.entries(call.args)
            .map(([k, v]) => `${k}="${v}"`)
            .join(' ')}`
        : '';
      lines.push(`- \`${call.tool}${argsStr}\` — ${call.why}`);
    }
  }

  return lines.join('\n');
}

/** Render a `CodebaseMapSummary` to terminal-friendly box output. */
export function renderMapPretty(map: CodebaseMapSummary): string {
  const ascii = process.env.CODEBASE_CONTEXT_ASCII === '1';
  const h = ascii ? '-' : '─';
  const v = ascii ? '|' : '│';
  const tl = ascii ? '+' : '┌';
  const tr = ascii ? '+' : '┐';
  const bl = ascii ? '+' : '└';
  const br = ascii ? '+' : '┘';
  const lm = ascii ? '+' : '├';
  const rm = ascii ? '+' : '┤';

  const width = 60;
  const inner = width - 2;

  function box(title: string, lines: string[]): string {
    const top = `${tl}${h.repeat(inner)}${tr}`;
    const mid = `${lm}${h.repeat(inner)}${rm}`;
    const bot = `${bl}${h.repeat(inner)}${br}`;
    const titleLine = `${v} ${title.padEnd(inner - 1)}${v}`;
    const contentLines = lines.map((l) => {
      const truncated = l.length > inner - 2 ? l.slice(0, inner - 5) + '...' : l;
      return `${v}  ${truncated.padEnd(inner - 2)}${v}`;
    });
    return [top, titleLine, mid, ...contentLines, bot].join('\n');
  }

  const sections: string[] = [];

  sections.push(box(`Codebase Map — ${map.project}`, []));

  const layerLines =
    map.architecture.layers.length === 0
      ? ['(none)']
      : map.architecture.layers.map((l) =>
          l.hubFile
            ? `${l.name}  ${l.fileCount} files  [${l.hubFile}]`
            : `${l.name}  ${l.fileCount} files`
        );
  sections.push(box('Architecture Layers', layerLines));

  const epLines =
    map.architecture.entrypoints.length === 0 ? ['(none detected)'] : map.architecture.entrypoints;
  sections.push(box('Entrypoints', epLines));

  const hubLines =
    map.architecture.hubFiles.length === 0 ? ['(none detected)'] : map.architecture.hubFiles;
  sections.push(box('Hub Files', hubLines));

  const kiLines =
    map.architecture.keyInterfaces.length === 0
      ? ['(none detected)']
      : map.architecture.keyInterfaces.map(
          (ki) => `${ki.name} ${ki.kind}  ${ki.file} (×${ki.importerCount})`
        );
  sections.push(box('Key Interfaces', kiLines));

  const apiLines =
    map.architecture.apiSurface.length === 0
      ? ['(none detected)']
      : map.architecture.apiSurface.map((s) => `${s.file}: ${s.exports.join(', ')}`);
  sections.push(box('API Surface', apiLines));

  const hotspotLines =
    map.architecture.hotspots.length === 0
      ? ['(none detected)']
      : map.architecture.hotspots.map((h) => `${h.file}  +${h.importerCount}/-${h.importCount}`);
  sections.push(box('Dependency Hotspots', hotspotLines));

  const patternLines =
    map.activePatterns.length === 0
      ? ['(no patterns)']
      : map.activePatterns.map((p) => `${p.name}: ${p.adoption} ${p.trend}`);
  sections.push(box('Active Patterns', patternLines));

  const exampleLines =
    map.bestExamples.length === 0
      ? ['(no examples)']
      : map.bestExamples.map((e) => `${e.file} (${e.score.toFixed(2)})`);
  sections.push(box('Best Examples', exampleLines));

  sections.push(
    box('Graph Stats', [
      `Files: ${map.graphStats.files}`,
      `Edges: ${map.graphStats.edges}`,
      `Avg Dependencies: ${map.graphStats.avgDependencies}`
    ])
  );

  const callLines =
    map.suggestedNextCalls.length === 0
      ? ['(no suggestions)']
      : map.suggestedNextCalls.map((c) => `${c.tool} — ${c.why}`);
  sections.push(box('Suggested Next Calls', callLines));

  return sections.join('\n');
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function sortByCountThenAlpha<T>(
  items: T[],
  getCount: (item: T) => number,
  getName: (item: T) => string
): T[] {
  return [...items].sort((a, b) => {
    const diff = getCount(b) - getCount(a);
    if (diff !== 0) return diff;
    return getName(a).localeCompare(getName(b));
  });
}

function maybeLimit<T>(items: T[], limit: number, mode: CodebaseMapMode): T[] {
  return mode === 'bounded' ? items.slice(0, limit) : items;
}

function filterAdjacencyGraph(
  graph: Record<string, string[]>,
  mode: CodebaseMapMode
): Record<string, string[]> {
  if (mode === 'full') {
    return graph;
  }

  return Object.fromEntries(
    Object.entries(graph)
      .filter(([file]) => isMapEligiblePath(file, mode))
      .map(([file, related]) => [file, related.filter((item) => isMapEligiblePath(item, mode))])
  );
}

function filterExportGraph(
  graph: Record<string, Array<{ name: string; type: string }>>,
  mode: CodebaseMapMode
): Record<string, Array<{ name: string; type: string }>> {
  if (mode === 'full') {
    return graph;
  }

  return Object.fromEntries(
    Object.entries(graph).filter(([file]) => isMapEligiblePath(file, mode))
  );
}

function isMapEligiblePath(filePath: string, mode: CodebaseMapMode): boolean {
  if (mode === 'full') {
    return true;
  }

  const normalizedPath = normalizeMapPath(filePath);
  if (!normalizedPath) {
    return false;
  }

  const segments = normalizedPath
    .split('/')
    .map((segment) => segment.toLowerCase())
    .filter(Boolean);

  if (segments.some((segment) => MAP_EXCLUDED_DIRECTORY_NAMES.has(segment))) {
    return false;
  }

  return !MAP_EXCLUDED_PATH_PATTERNS.some((pattern) => pattern.test(normalizedPath));
}

function normalizeMapPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}
