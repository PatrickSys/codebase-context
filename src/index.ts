#!/usr/bin/env node
import {
  currentIndexSnapshot,
  resolveIndexArtifact,
  withAvailableIndexSnapshot
} from './core/index-generation.js';

/**
 * MCP Server for Codebase Context
 * Provides codebase indexing and semantic search capabilities
 */

import { promises as fs, realpathSync } from 'fs';

import path from 'path';
import { fileURLToPath } from 'url';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { ProjectConfig } from './server/config.js';
import type { Resource } from '@modelcontextprotocol/sdk/types.js';
import {
  CodebaseIndexer,
  formatIndexingCompleteLine,
  type IndexerOptions
} from './core/indexer.js';

import { analyzerRegistry } from './core/analyzer-registry.js';
import { AngularAnalyzer } from './analyzers/angular/index.js';
import { NextJsAnalyzer } from './analyzers/nextjs/index.js';
import { NestJsAnalyzer } from './analyzers/nestjs/index.js';
import { ReactAnalyzer } from './analyzers/react/index.js';
import { GenericAnalyzer } from './analyzers/generic/index.js';
import { IndexSignalSchema, type IndexSignal } from './core/index-signal.js';
export type { IndexSignal } from './core/index-signal.js';
import { IndexCorruptedError } from './errors/index.js';
import { appendMemoryFile } from './memory/store.js';
import { handleCliCommand, httpPortFlagOrExit, isCliCommand } from './cli.js';
import { PKG_VERSION } from './package-version.js';
import { startFileWatcher } from './core/file-watcher.js';
import { parseGitLogLineToMemory } from './memory/git-memory.js';
import {
  CONTEXT_RESOURCE_URI,
  FULL_CONTEXT_RESOURCE_URI,
  buildProjectContextResourceUri,
  buildProjectFullContextResourceUri,
  getProjectPathFromContextResourceUri,
  getProjectPathFromFullContextResourceUri,
  isContextResourceUri,
  isFullContextResourceUri
} from './resources/uri.js';
import {
  generateCodebaseIntelligence,
  generateFullCodebaseIntelligence
} from './resources/codebase-intelligence.js';
import { EXCLUDED_GLOB_PATTERNS, KEYWORD_INDEX_FILENAME } from './constants/codebase-context.js';
import {
  discoverProjectsWithinRoot,
  findNearestProjectBoundary,
  isPathWithin
} from './utils/project-discovery.js';
import {
  readIndexMeta,
  validateIndexArtifacts,
  hasCommittedIndex,
  type IndexMeta
} from './core/index-meta.js';
import { assertEmbeddingRuntimeAvailable } from './embeddings/index.js';
import { assertStorageRuntimeAvailable } from './storage/index.js';
import { TOOLS, dispatchTool, type ToolContext, type ToolResponse } from './tools/index.js';
import { finalizeRelationshipPayload } from './tools/get-code-relationships.js';
import { finalizeSearchPayloadText } from './tools/search-payload-budget.js';
import type { ProjectDescriptor, ToolPaths } from './tools/types.js';
import {
  getOrCreateProject,
  getAllProjects,
  getProject,
  makePaths,
  makeLegacyPaths,
  normalizeRootKey,
  removeProject,
  stopProjectWatcher,
  stopAllProjectWatchers,
  type ProjectRuntimeOverrides,
  type ProjectState
} from './project-state.js';

analyzerRegistry.register(new AngularAnalyzer());
analyzerRegistry.register(new NextJsAnalyzer());
analyzerRegistry.register(new NestJsAnalyzer());
analyzerRegistry.register(new ReactAnalyzer());
analyzerRegistry.register(new GenericAnalyzer());

let createServer!: typeof import('./server/factory.js').createServer;
let startHttpServer!: typeof import('./server/http.js').startHttpServer;
let loadServerConfig!: typeof import('./server/config.js').loadServerConfig;
let StdioServerTransport!: typeof import('@modelcontextprotocol/sdk/server/stdio.js').StdioServerTransport;
let CallToolRequestSchema!: typeof import('@modelcontextprotocol/sdk/types.js').CallToolRequestSchema;
let ListToolsRequestSchema!: typeof import('@modelcontextprotocol/sdk/types.js').ListToolsRequestSchema;
let ListResourcesRequestSchema!: typeof import('@modelcontextprotocol/sdk/types.js').ListResourcesRequestSchema;
let ReadResourceRequestSchema!: typeof import('@modelcontextprotocol/sdk/types.js').ReadResourceRequestSchema;
let RootsListChangedNotificationSchema!: typeof import('@modelcontextprotocol/sdk/types.js').RootsListChangedNotificationSchema;
let assertToolInputWithinLimits!: typeof import('./server/tool-input-limits.js').assertToolInputWithinLimits;
let server!: Server;
let mcpRuntimeReady = false;
let mcpRuntimePromise: Promise<void> | undefined;

// Flags that are NOT project paths — skip them when resolving the bootstrap root.
const KNOWN_FLAGS = new Set([
  '--http',
  '--port',
  '--help',
  '--embeddings',
  '--no-embeddings',
  '--version',
  '-v'
]);

function canonicalEntrypointPath(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  try {
    const canonicalPath = path.normalize(realpathSync(filePath));
    return process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath;
  } catch {
    return undefined;
  }
}

// Resolve symlink launchers while keeping imports and unrelated index files inert.
const moduleEntrypointPath = canonicalEntrypointPath(fileURLToPath(import.meta.url));
const processEntrypointPath = canonicalEntrypointPath(process.argv[1]);
const isDirectRun =
  moduleEntrypointPath !== undefined && moduleEntrypointPath === processEntrypointPath;
const directSubcommand = process.argv[2];
const isDirectCliSubcommand =
  isDirectRun &&
  typeof directSubcommand === 'string' &&
  (isCliCommand(directSubcommand) ||
    directSubcommand === 'help' ||
    directSubcommand === '--help' ||
    directSubcommand === '--version' ||
    directSubcommand === '-v');

if (
  !isDirectCliSubcommand &&
  process.argv.includes('--embeddings') &&
  process.argv.includes('--no-embeddings')
) {
  console.error('Choose either --embeddings or --no-embeddings, not both.');
  process.exit(1);
}
const bootstrapSkipEmbedding = process.argv.includes('--no-embeddings')
  ? true
  : process.argv.includes('--embeddings')
    ? false
    : undefined;

// Resolve optional bootstrap root with validation handled later in main().
function resolveRootPath(): string | undefined {
  if (isDirectRun && directSubcommand === 'help') {
    return undefined;
  }

  const envPath = process.env.CODEBASE_ROOT;

  // Walk argv starting at position 2, skip known flags and their values.
  let arg: string | undefined;
  for (let i = 2; i < process.argv.length; i++) {
    const token = process.argv[i];
    if (!token) continue;
    if (KNOWN_FLAGS.has(token)) {
      if (token === '--port') i++; // skip the value that follows --port
      continue;
    }
    if (!token.startsWith('-')) {
      arg = token;
      break;
    }
  }

  // Priority: CLI arg > env var. Do not fall back to cwd in MCP mode.
  const configuredRoot = arg || envPath;
  if (!configuredRoot) {
    return undefined;
  }

  return path.resolve(configuredRoot);
}

const primaryRootPath = resolveRootPath();
const toolNames = new Set(TOOLS.map((tool) => tool.name));
const knownRoots = new Map<string, { rootPath: string; label?: string }>();
/** Roots loaded from config file — preserved across syncKnownRoots() refreshes. */
const configRoots = new Map<string, { rootPath: string }>();
const discoveredProjectPaths = new Map<string, string>();
let clientRootsEnabled = false;
const projectSourcesByKey = new Map<string, ProjectDescriptor['source']>();
const projectAccessOrder = new Map<string, number>();
let activeProjectKey: string | undefined;
let nextProjectAccessOrder = 1;
const MAX_WATCHED_PROJECTS = 5;
const PROJECT_DISCOVERY_MAX_DEPTH = 4;
const debounceEnv = Number.parseInt(process.env.CODEBASE_CONTEXT_DEBOUNCE_MS ?? '', 10);
const watcherDebounceMs = Number.isFinite(debounceEnv) && debounceEnv >= 0 ? debounceEnv : 2000;
const stdioIdleTimeoutEnv = Number.parseInt(
  process.env.CODEBASE_CONTEXT_STDIO_IDLE_TIMEOUT_MS ?? '',
  10
);
const STDIO_IDLE_TIMEOUT_MS =
  Number.isFinite(stdioIdleTimeoutEnv) && stdioIdleTimeoutEnv >= 0 ? stdioIdleTimeoutEnv : 0;
let noteSessionActivity: () => void = () => undefined;
let beginTrackedSessionWork: () => void = () => undefined;
let endTrackedSessionWork: () => void = () => undefined;

async function withTrackedSessionActivity<T>(handler: () => Promise<T>): Promise<T> {
  noteSessionActivity();
  beginTrackedSessionWork();
  try {
    return await handler();
  } finally {
    noteSessionActivity();
    endTrackedSessionWork();
  }
}

async function ensureMcpRuntimeLoaded(): Promise<void> {
  if (mcpRuntimeReady) {
    return;
  }

  mcpRuntimePromise ??= (async () => {
    const [
      factoryModule,
      httpModule,
      configModule,
      stdioModule,
      sdkTypesModule,
      toolInputLimitsModule
    ] = await Promise.all([
      import('./server/factory.js'),
      import('./server/http.js'),
      import('./server/config.js'),
      import('@modelcontextprotocol/sdk/server/stdio.js'),
      import('@modelcontextprotocol/sdk/types.js'),
      import('./server/tool-input-limits.js')
    ]);

    createServer = factoryModule.createServer;
    startHttpServer = httpModule.startHttpServer;
    loadServerConfig = configModule.loadServerConfig;
    StdioServerTransport = stdioModule.StdioServerTransport;
    CallToolRequestSchema = sdkTypesModule.CallToolRequestSchema;
    ListToolsRequestSchema = sdkTypesModule.ListToolsRequestSchema;
    ListResourcesRequestSchema = sdkTypesModule.ListResourcesRequestSchema;
    ReadResourceRequestSchema = sdkTypesModule.ReadResourceRequestSchema;
    RootsListChangedNotificationSchema = sdkTypesModule.RootsListChangedNotificationSchema;
    assertToolInputWithinLimits = toolInputLimitsModule.assertToolInputWithinLimits;
    server = createServer({ name: 'codebase-context', version: PKG_VERSION }, registerHandlers);
    mcpRuntimeReady = true;
  })();

  await mcpRuntimePromise;
}

type ProjectResolution =
  | { ok: true; project: ProjectState }
  | { ok: false; response: ToolResponse };

export function finalizeJsonTextPayload(
  payload: Record<string, unknown>,
  relationshipResponse = false
): string {
  if (relationshipResponse) {
    return finalizeRelationshipPayload(payload);
  }

  const mode =
    typeof payload.budget === 'object' &&
    payload.budget !== null &&
    'mode' in payload.budget &&
    (payload.budget.mode === 'compact' || payload.budget.mode === 'full')
      ? payload.budget.mode
      : undefined;

  if (!mode) {
    return JSON.stringify(payload);
  }

  return finalizeSearchPayloadText(payload, { mode });
}

function registerKnownRoot(rootPath: string): string {
  const resolvedRootPath = path.resolve(rootPath);
  knownRoots.set(normalizeRootKey(resolvedRootPath), { rootPath: resolvedRootPath });
  rememberProjectPath(resolvedRootPath, 'root');
  return resolvedRootPath;
}

function getKnownRootPaths(): string[] {
  return Array.from(knownRoots.values())
    .map((entry) => entry.rootPath)
    .sort((a, b) => a.localeCompare(b));
}

function getKnownRootLabel(rootPath: string): string | undefined {
  return knownRoots.get(normalizeRootKey(rootPath))?.label;
}

function getContainingKnownRoot(rootPath: string): string | undefined {
  const orderedRoots = getKnownRootPaths().sort((a, b) => b.length - a.length);
  return orderedRoots.find((knownRootPath) => isPathWithin(knownRootPath, rootPath));
}

function classifyProjectSource(rootPath: string): ProjectDescriptor['source'] {
  const rootKey = normalizeRootKey(rootPath);
  if (knownRoots.has(rootKey)) {
    return 'root';
  }
  return getContainingKnownRoot(rootPath) ? 'subdirectory' : 'ad_hoc';
}

function touchProject(rootPath: string): void {
  projectAccessOrder.set(normalizeRootKey(rootPath), nextProjectAccessOrder++);
}

function rememberProjectPath(
  rootPath: string,
  source: ProjectDescriptor['source'] = classifyProjectSource(rootPath),
  options: { touch?: boolean } = {}
): void {
  const resolvedRootPath = path.resolve(rootPath);
  const rootKey = normalizeRootKey(resolvedRootPath);
  const existingSource = projectSourcesByKey.get(rootKey);

  if (
    !existingSource ||
    source === 'root' ||
    (source === 'subdirectory' && existingSource === 'ad_hoc')
  ) {
    projectSourcesByKey.set(rootKey, source);
  }

  if (options.touch !== false) {
    touchProject(resolvedRootPath);
  }
}

function registerDiscoveredProjectPath(
  rootPath: string,
  source: ProjectDescriptor['source'] = 'subdirectory'
): void {
  const resolvedRootPath = path.resolve(rootPath);
  discoveredProjectPaths.set(normalizeRootKey(resolvedRootPath), resolvedRootPath);
  rememberProjectPath(resolvedRootPath, source, { touch: false });
}

function clearDiscoveredProjectPaths(): void {
  discoveredProjectPaths.clear();
}

function getTrackedRootPathByKey(rootKey: string): string | undefined {
  if (knownRoots.has(rootKey)) {
    return knownRoots.get(rootKey)?.rootPath;
  }

  const project = Array.from(getAllProjects()).find(
    (entry) => normalizeRootKey(entry.rootPath) === rootKey
  );
  return project?.rootPath;
}

function forgetProjectPath(rootPath: string): void {
  const rootKey = normalizeRootKey(rootPath);
  projectSourcesByKey.delete(rootKey);
  projectAccessOrder.delete(rootKey);
  if (activeProjectKey === rootKey) {
    activeProjectKey = undefined;
  }
}

function formatProjectLabel(rootPath: string): string {
  const knownRootLabel = getKnownRootLabel(rootPath);
  if (knownRootLabel) {
    return knownRootLabel;
  }

  const containingRoot = getContainingKnownRoot(rootPath);
  if (containingRoot) {
    const relativePath = path.relative(containingRoot, rootPath);
    if (!relativePath) {
      return getKnownRootLabel(containingRoot) ?? (path.basename(rootPath) || rootPath);
    }
    return relativePath.replace(/\\/g, '/');
  }
  return path.basename(rootPath) || rootPath;
}

function getRelativeProjectPath(rootPath: string): string | undefined {
  const containingRoot = getContainingKnownRoot(rootPath);
  if (!containingRoot) return undefined;

  const relativePath = path.relative(containingRoot, rootPath).replace(/\\/g, '/');
  return relativePath || undefined;
}

function getProjectIndexStatus(rootPath: string): ProjectDescriptor['indexStatus'] {
  return getProject(rootPath)?.indexState.status ?? 'idle';
}

function buildProjectDescriptor(rootPath: string): ProjectDescriptor {
  const resolvedRootPath = path.resolve(rootPath);
  const rootKey = normalizeRootKey(resolvedRootPath);
  rememberProjectPath(resolvedRootPath, classifyProjectSource(resolvedRootPath), { touch: false });
  return {
    project: resolvedRootPath,
    label: formatProjectLabel(resolvedRootPath),
    rootPath: resolvedRootPath,
    relativePath: getRelativeProjectPath(resolvedRootPath),
    active: activeProjectKey === rootKey,
    source: projectSourcesByKey.get(rootKey) ?? classifyProjectSource(resolvedRootPath),
    indexStatus: getProjectIndexStatus(resolvedRootPath)
  };
}

function listProjectDescriptors(): ProjectDescriptor[] {
  const rootPaths = new Map<string, string>();
  for (const rootPath of getKnownRootPaths()) {
    rootPaths.set(normalizeRootKey(rootPath), rootPath);
  }
  for (const [projectKey, rootPath] of discoveredProjectPaths.entries()) {
    rootPaths.set(projectKey, rootPath);
  }
  for (const project of getAllProjects()) {
    rootPaths.set(normalizeRootKey(project.rootPath), project.rootPath);
  }

  const descriptors = Array.from(rootPaths.values())
    .map((rootPath) => buildProjectDescriptor(rootPath))
    .sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      if (a.source !== b.source) {
        const weight: Record<ProjectDescriptor['source'], number> = {
          root: 0,
          subdirectory: 1,
          ad_hoc: 2
        };
        return weight[a.source] - weight[b.source];
      }
      return a.label.localeCompare(b.label);
    });

  const duplicates = new Set<string>();
  const counts = new Map<string, number>();
  for (const descriptor of descriptors) {
    counts.set(descriptor.label, (counts.get(descriptor.label) ?? 0) + 1);
  }
  for (const [label, count] of counts.entries()) {
    if (count > 1) {
      duplicates.add(label);
    }
  }

  return descriptors.map((descriptor) => {
    if (!duplicates.has(descriptor.label)) {
      return descriptor;
    }

    const containingRoot = getContainingKnownRoot(descriptor.rootPath);
    const rootHint =
      (containingRoot && getKnownRootLabel(containingRoot)) ||
      (containingRoot && path.basename(containingRoot)) ||
      path.basename(descriptor.rootPath);

    return {
      ...descriptor,
      label: `${descriptor.label} (${rootHint})`
    };
  });
}

function getActiveProjectDescriptor(): ProjectDescriptor | undefined {
  if (!activeProjectKey) return undefined;
  const trackedRootPath = getTrackedRootPathByKey(activeProjectKey);

  if (!trackedRootPath) {
    activeProjectKey = undefined;
    return undefined;
  }

  return buildProjectDescriptor(trackedRootPath);
}

function setActiveProject(rootPath: string): void {
  const resolvedRootPath = path.resolve(rootPath);
  activeProjectKey = normalizeRootKey(resolvedRootPath);
  rememberProjectPath(resolvedRootPath);
}

async function syncKnownRoots(
  rootEntries: Array<{ rootPath: string; label?: string }>
): Promise<void> {
  const watcherClosures: Promise<void>[] = [];
  const nextRoots = new Map<string, { rootPath: string; label?: string }>();
  const normalizedRoots =
    rootEntries.length > 0 ? rootEntries : primaryRootPath ? [{ rootPath: primaryRootPath }] : [];

  for (const entry of normalizedRoots) {
    const resolvedRootPath = path.resolve(entry.rootPath);
    nextRoots.set(normalizeRootKey(resolvedRootPath), {
      rootPath: resolvedRootPath,
      label: entry.label?.trim() || undefined
    });
  }

  // Always include config-registered roots — config is additive (REPO-03)
  for (const [rootKey, rootEntry] of configRoots.entries()) {
    if (!nextRoots.has(rootKey)) {
      nextRoots.set(rootKey, rootEntry);
    }
  }

  for (const [rootKey, existingRoot] of knownRoots.entries()) {
    if (!nextRoots.has(rootKey)) {
      watcherClosures.push(removeProject(existingRoot.rootPath));
      forgetProjectPath(existingRoot.rootPath);
    }
  }

  for (const project of getAllProjects()) {
    const stillAllowed = Array.from(nextRoots.values()).some((knownRoot) =>
      isPathWithin(knownRoot.rootPath, project.rootPath)
    );
    if (!stillAllowed) {
      watcherClosures.push(removeProject(project.rootPath));
      forgetProjectPath(project.rootPath);
    }
  }

  knownRoots.clear();
  clearDiscoveredProjectPaths();
  for (const [rootKey, rootEntry] of nextRoots.entries()) {
    knownRoots.set(rootKey, rootEntry);
    rememberProjectPath(rootEntry.rootPath, 'root', { touch: false });
  }

  if (activeProjectKey) {
    if (!getTrackedRootPathByKey(activeProjectKey)) {
      activeProjectKey = undefined;
    }
  }
  await Promise.all(watcherClosures);
}

function parseProjectSelector(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;

  const trimmedValue = value.trim();
  if (!trimmedValue) return undefined;

  return trimmedValue;
}

function parseProjectDirectory(value: unknown): string | undefined {
  const selector = parseProjectSelector(value);
  if (!selector) return undefined;

  return selector.startsWith('file://')
    ? path.resolve(fileURLToPath(selector))
    : path.resolve(selector);
}

function getProjectSourceForResolvedPath(rootPath: string): ProjectDescriptor['source'] {
  return getContainingKnownRoot(rootPath) ? 'subdirectory' : 'ad_hoc';
}

async function resolveProjectFromAbsolutePath(resolvedPath: string): Promise<ProjectResolution> {
  const absolutePath = path.resolve(resolvedPath);
  const containingRoot = getContainingKnownRoot(absolutePath);

  if (clientRootsEnabled && getKnownRootPaths().length > 0 && !containingRoot) {
    return {
      ok: false,
      response: buildProjectSelectionError(
        'unknown_project',
        'Requested project is not under an active MCP root.'
      )
    };
  }

  let stats;
  try {
    stats = await fs.stat(absolutePath);
  } catch {
    return {
      ok: false,
      response: buildProjectSelectionError(
        'unknown_project',
        `project does not exist: ${absolutePath}`
      )
    };
  }

  const lookupPath = stats.isDirectory() ? absolutePath : path.dirname(absolutePath);
  const exactDescriptor = listProjectDescriptors().find(
    (descriptor) => normalizeRootKey(descriptor.rootPath) === normalizeRootKey(lookupPath)
  );
  if (exactDescriptor) {
    const project = getOrCreateProject(exactDescriptor.rootPath);
    if (exactDescriptor.source === 'subdirectory') {
      registerDiscoveredProjectPath(exactDescriptor.rootPath, 'subdirectory');
    } else {
      rememberProjectPath(exactDescriptor.rootPath, exactDescriptor.source, { touch: false });
    }
    return { ok: true, project };
  }

  const nearestBoundary = await findNearestProjectBoundary(absolutePath, containingRoot);
  const resolvedProjectPath =
    nearestBoundary?.rootPath ?? containingRoot ?? (stats.isDirectory() ? absolutePath : undefined);

  if (!resolvedProjectPath) {
    return {
      ok: false,
      response: buildProjectSelectionError(
        'unknown_project',
        `project was not found from path: ${absolutePath}`
      )
    };
  }

  const invalidProjectResponse = await validateResolvedProjectPath(resolvedProjectPath);
  if (invalidProjectResponse) {
    return { ok: false, response: invalidProjectResponse };
  }

  const projectSource = getProjectSourceForResolvedPath(resolvedProjectPath);
  if (projectSource === 'subdirectory') {
    registerDiscoveredProjectPath(resolvedProjectPath, 'subdirectory');
  } else {
    rememberProjectPath(resolvedProjectPath, projectSource, { touch: false });
  }

  const project = getOrCreateProject(resolvedProjectPath);
  return { ok: true, project };
}

function buildProjectSelectionPayload(
  status: 'success' | 'selection_required' | 'error',
  message: string,
  project?: ProjectState,
  extras: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    status,
    message,
    activeProject: project
      ? buildProjectDescriptor(project.rootPath)
      : (getActiveProjectDescriptor() ?? null),
    availableProjects: listProjectDescriptors(),
    ...extras
  };
}

function buildProjectSelectionError(
  errorCode: 'selection_required' | 'unknown_project',
  message: string,
  extras: Record<string, unknown> = {}
): ToolResponse {
  const status = errorCode === 'selection_required' ? 'selection_required' : 'error';
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          { ...buildProjectSelectionPayload(status, message, undefined, extras), errorCode },
          null,
          2
        )
      }
    ],
    isError: true
  };
}

function createToolContext(project: ProjectState): ToolContext {
  return {
    indexState: project.indexState,
    paths: project.paths,
    rootPath: project.rootPath,
    project: buildProjectDescriptor(project.rootPath),
    performIndexing: (incrementalOnly, _reason, skipEmbedding) =>
      performIndexing(project, incrementalOnly, skipEmbedding),
    listProjects: () => listProjectDescriptors(),
    getActiveProject: () => getActiveProjectDescriptor()
  };
}

function createWorkspaceToolContext(): ToolContext {
  const fallbackRootPath = primaryRootPath ?? path.resolve(process.cwd());
  return {
    indexState: { status: 'idle' },
    paths: makePaths(fallbackRootPath),
    rootPath: fallbackRootPath,
    performIndexing: () => undefined,
    listProjects: () => listProjectDescriptors(),
    getActiveProject: () => getActiveProjectDescriptor()
  };
}

if (primaryRootPath) {
  registerKnownRoot(primaryRootPath);
}

export const INDEX_CONSUMING_TOOL_NAMES = [
  'search_codebase',
  'get_symbol_references',
  'get_code_relationships',
  'detect_circular_dependencies',
  'get_team_patterns',
  'get_codebase_metadata',
  'get_codebase_health'
] as const;

export const INDEX_CONSUMING_RESOURCE_NAMES = ['Codebase Intelligence'] as const;

async function requireValidIndex(project: ProjectState): Promise<IndexSignal> {
  const meta = await readIndexMeta(project.rootPath);
  await validateIndexArtifacts(project.rootPath, meta);

  const requestedSkipEmbedding = project.runtimeOverrides.skipEmbedding ?? bootstrapSkipEmbedding;
  if (
    requestedSkipEmbedding !== undefined &&
    (meta.artifacts.vectorDb.embeddingEnabled ?? true) !== !requestedSkipEmbedding
  ) {
    const reason = `Index embedding mode differs from explicit configuration; rebuilding ${project.rootPath}`;
    console.error(`[Index] ${reason}`);
    void performIndexing(project);
    return {
      status: 'indexing',
      confidence: 'low',
      action: 'rebuild-started',
      reason
    };
  }

  // Optional artifact presence informs confidence.
  const hasIntelligence = await fileExists(
    await resolveIndexArtifact(project.rootPath, 'intelligence.json', meta)
  );

  return {
    status: 'ready',
    confidence: hasIntelligence ? 'high' : 'low',
    action: 'served',
    ...(hasIntelligence ? {} : { reason: 'Optional intelligence artifact missing' })
  };
}

async function ensureValidIndexOrAutoHeal(project: ProjectState): Promise<IndexSignal> {
  if (project.indexState.status === 'indexing' && !(await hasCommittedIndex(project.rootPath))) {
    return {
      status: 'indexing',
      confidence: 'low',
      action: 'served',
      reason: 'Indexing in progress'
    };
  }

  try {
    return await requireValidIndex(project);
  } catch (error) {
    if (error instanceof IndexCorruptedError) {
      const reason = error.message;
      console.error(`[Index] ${reason}`);
      console.error('[Auto-Heal] Triggering background re-index...');

      // Fire-and-forget: don't block the tool call
      void performIndexing(project);

      return {
        status: 'indexing',
        confidence: 'low',
        action: 'rebuild-started',
        reason: `Auto-heal triggered: ${reason}`
      };
    }

    throw error;
  }
}

async function validateResolvedProjectPath(rootPath: string): Promise<ToolResponse | undefined> {
  try {
    const stats = await fs.stat(rootPath);
    if (!stats.isDirectory()) {
      return buildProjectSelectionError(
        'unknown_project',
        `project is not a directory: ${rootPath}`
      );
    }

    if (clientRootsEnabled && getKnownRootPaths().length > 0 && !getContainingKnownRoot(rootPath)) {
      return buildProjectSelectionError(
        'unknown_project',
        'Requested project is not under an active MCP root.'
      );
    }

    return undefined;
  } catch {
    return buildProjectSelectionError('unknown_project', `project does not exist: ${rootPath}`);
  }
}

async function resolveProjectSelector(selector: string): Promise<ProjectResolution> {
  const trimmedSelector = selector.trim();
  if (!trimmedSelector) {
    return {
      ok: false,
      response: buildProjectSelectionError(
        'unknown_project',
        'project must be a non-empty absolute path, file:// URI, or relative subproject path.'
      )
    };
  }

  if (trimmedSelector.startsWith('file://') || path.isAbsolute(trimmedSelector)) {
    const resolvedPath = parseProjectDirectory(trimmedSelector);
    if (!resolvedPath) {
      return {
        ok: false,
        response: buildProjectSelectionError(
          'unknown_project',
          'project must be a non-empty absolute path, file:// URI, or relative subproject path.'
        )
      };
    }
    return resolveProjectFromAbsolutePath(resolvedPath);
  }

  const normalizedSelector = trimmedSelector.replace(/\\/g, '/').replace(/^\.\/+/, '');
  const descriptorMatches = listProjectDescriptors().filter(
    (descriptor) =>
      descriptor.label === normalizedSelector ||
      descriptor.relativePath === normalizedSelector ||
      path.basename(descriptor.rootPath) === normalizedSelector
  );

  if (descriptorMatches.length === 1) {
    const matchedRootPath = descriptorMatches[0].rootPath;
    if (descriptorMatches[0].source === 'subdirectory') {
      registerDiscoveredProjectPath(matchedRootPath, 'subdirectory');
    } else {
      rememberProjectPath(matchedRootPath, classifyProjectSource(matchedRootPath), {
        touch: false
      });
    }
    const project = getOrCreateProject(matchedRootPath);
    return { ok: true, project };
  }

  if (descriptorMatches.length > 1) {
    return {
      ok: false,
      response: buildProjectSelectionError(
        'selection_required',
        `Project selector "${normalizedSelector}" matches multiple known projects. Retry with an absolute path.`,
        {
          reason: 'project_selector_ambiguous',
          nextAction: 'retry_with_project'
        }
      )
    };
  }

  const matchingProjects = getKnownRootPaths()
    .map((rootPath) => ({ rootPath, candidatePath: path.resolve(rootPath, normalizedSelector) }))
    .filter(({ rootPath, candidatePath }) => isPathWithin(rootPath, candidatePath))
    .map(({ candidatePath }) => candidatePath);

  const resolvedMatches = new Map<string, ProjectState>();
  for (const candidatePath of matchingProjects) {
    const resolution = await resolveProjectFromAbsolutePath(candidatePath);
    if (resolution.ok) {
      resolvedMatches.set(normalizeRootKey(resolution.project.rootPath), resolution.project);
      continue;
    }

    const payload = JSON.parse(resolution.response.content?.[0]?.text ?? '{}') as {
      errorCode?: string;
    };
    if (payload.errorCode !== 'unknown_project') {
      return resolution;
    }
  }

  if (resolvedMatches.size === 1) {
    const project = Array.from(resolvedMatches.values())[0];
    return { ok: true, project };
  }

  if (resolvedMatches.size > 1) {
    return {
      ok: false,
      response: buildProjectSelectionError(
        'selection_required',
        `Relative project path "${normalizedSelector}" matches multiple configured roots. Retry with an absolute path.`,
        {
          reason: 'relative_project_ambiguous',
          nextAction: 'retry_with_project'
        }
      )
    };
  }

  return {
    ok: false,
    response: buildProjectSelectionError(
      'unknown_project',
      `Relative project path "${normalizedSelector}" was not found under any configured root.`
    )
  };
}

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

export type { IndexState } from './tools/types.js';

/**
 * Register all MCP request handlers on a Server instance.
 * Exported so HTTP mode can wire up per-session servers with the
 * same handler logic that closes over module-level state.
 */
export function registerHandlers(target: Server): void {
  target.setRequestHandler(ListToolsRequestSchema, async () =>
    withTrackedSessionActivity(async () => ({ tools: TOOLS }))
  );

  target.setRequestHandler(ListResourcesRequestSchema, async () =>
    withTrackedSessionActivity(async () => ({ resources: buildResources() }))
  );

  target.setRequestHandler(ReadResourceRequestSchema, async (request) =>
    withTrackedSessionActivity(async () => {
      const uri = request.params.uri;
      const explicitProjectPath = getProjectPathFromContextResourceUri(uri);
      const explicitFullProjectPath = getProjectPathFromFullContextResourceUri(uri);

      if (explicitFullProjectPath) {
        const selection = await resolveProjectSelector(explicitFullProjectPath);
        if (!selection.ok) {
          throw new Error(`Unknown project resource: ${uri}`);
        }

        const project = selection.project;
        setActiveProject(project.rootPath);
        return {
          contents: [
            {
              uri: buildProjectFullContextResourceUri(project.rootPath),
              mimeType: 'text/plain',
              text: await readProjectContext(project, true)
            }
          ]
        };
      }

      if (explicitProjectPath) {
        const selection = await resolveProjectSelector(explicitProjectPath);
        if (!selection.ok) {
          throw new Error(`Unknown project resource: ${uri}`);
        }

        const project = selection.project;
        setActiveProject(project.rootPath);
        return {
          contents: [
            {
              uri: buildProjectContextResourceUri(project.rootPath),
              mimeType: 'text/plain',
              text: await readProjectContext(project, false)
            }
          ]
        };
      }

      if (isFullContextResourceUri(uri)) {
        const project = await resolveProjectForResource();
        return {
          contents: [
            {
              uri: FULL_CONTEXT_RESOURCE_URI,
              mimeType: 'text/plain',
              text: project
                ? await readProjectContext(project, true)
                : buildProjectSelectionMessage()
            }
          ]
        };
      }

      if (isContextResourceUri(uri)) {
        const project = await resolveProjectForResource();
        return {
          contents: [
            {
              uri: CONTEXT_RESOURCE_URI,
              mimeType: 'text/plain',
              text: project
                ? await readProjectContext(project, false)
                : buildProjectSelectionMessage()
            }
          ]
        };
      }

      throw new Error(`Unknown resource: ${uri}`);
    })
  );

  target.setRequestHandler(CallToolRequestSchema, async (request) =>
    withTrackedSessionActivity(async () => {
      assertToolInputWithinLimits(request.params.arguments);
      const { name, arguments: args } = request.params;
      const normalizedArgs =
        args && typeof args === 'object' && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {};

      try {
        if (!toolNames.has(name)) {
          return await dispatchTool(name, normalizedArgs, createWorkspaceToolContext());
        }

        const projectResolution = await resolveProjectForTool(normalizedArgs);
        if (!projectResolution.ok) {
          return projectResolution.response;
        }

        const project = projectResolution.project;
        const consumesIndex = (INDEX_CONSUMING_TOOL_NAMES as readonly string[]).includes(name);
        return await withProjectIndex(project, consumesIndex, async (blocked) => {
          if (blocked && consumesIndex) {
            return {
              ...(blocked.status === 'error' ? { isError: true } : {}),
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    status: blocked.status,
                    message: blocked.message,
                    project: {
                      ...buildProjectDescriptor(project.rootPath),
                      indexStatus: blocked.status
                    }
                  })
                }
              ]
            };
          }
          // Gate INDEX_CONSUMING tools on a valid, healthy index
          let indexSignal: IndexSignal | undefined;
          if (consumesIndex) {
            if (
              project.indexState.status === 'indexing' &&
              !(await hasCommittedIndex(project.rootPath))
            ) {
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      status: 'indexing',
                      message: 'Index build in progress. Check indexing status, then retry.'
                    })
                  }
                ]
              };
            }
            if (
              project.indexState.status === 'error' &&
              !(await hasCommittedIndex(project.rootPath))
            ) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      status: 'error',
                      message: `Indexer error: ${project.indexState.error}`
                    })
                  }
                ]
              };
            }
            indexSignal = await ensureValidIndexOrAutoHeal(project);
            if (indexSignal.action === 'rebuild-started') {
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      status: 'indexing',
                      message: 'Index rebuild in progress. Check indexing status, then retry.',
                      index: indexSignal
                    })
                  }
                ]
              };
            }
          }

          const ctx = createToolContext(project);
          if (blocked && name === 'get_indexing_status') {
            ctx.indexState = {
              ...ctx.indexState,
              status: blocked.status,
              ...(blocked.status === 'error' ? { error: blocked.message } : {})
            };
          }
          const result = await dispatchTool(name, normalizedArgs, ctx);

          // Inject routing/index metadata into JSON responses so agents can reuse the resolved project safely.
          if (indexSignal !== undefined && result.content?.[0]) {
            try {
              const parsed = JSON.parse(result.content[0].text);
              const lateSignal = IndexSignalSchema.safeParse(parsed.index);
              let finalSignal =
                lateSignal.success && lateSignal.data.status === parsed.status
                  ? lateSignal.data
                  : indexSignal;
              if (
                lateSignal.success &&
                lateSignal.data.action.startsWith('rebuild-') &&
                project.indexState.status === 'error'
              ) {
                parsed.status = 'error';
                parsed.message = `Index recovery failed: ${project.indexState.error ?? 'unknown error'}`;
                finalSignal = {
                  status: 'error',
                  confidence: 'low',
                  action: 'rebuild-failed',
                  reason: parsed.message
                };
                result.isError = true;
              }
              result.content[0] = {
                type: 'text',
                text: finalizeJsonTextPayload(
                  {
                    ...parsed,
                    index: finalSignal,
                    project: buildProjectDescriptor(project.rootPath)
                  },
                  name === 'get_code_relationships'
                )
              };
            } catch {
              /* response wasn't JSON, skip injection */
            }
          } else if (result.content?.[0]) {
            try {
              const parsed = JSON.parse(result.content[0].text);
              result.content[0] = {
                type: 'text',
                text: finalizeJsonTextPayload(
                  {
                    ...parsed,
                    project: {
                      ...buildProjectDescriptor(project.rootPath),
                      ...(name === 'get_indexing_status' && blocked
                        ? { indexStatus: blocked.status }
                        : {})
                    }
                  },
                  name === 'get_code_relationships'
                )
              };
            } catch {
              /* response wasn't JSON, skip injection */
            }
          }

          return result;
        });
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Unexpected error: ${error instanceof Error ? error.message : String(error)}`
            }
          ],
          isError: true
        };
      }
    })
  );
}

function buildResources(): Resource[] {
  const resources: Resource[] = [
    {
      uri: CONTEXT_RESOURCE_URI,
      name: 'Codebase Intelligence',
      description:
        'Context for the active project in this MCP session. In multi-project sessions, this falls back to a workspace overview until a project is selected.',
      mimeType: 'text/plain'
    },
    {
      uri: FULL_CONTEXT_RESOURCE_URI,
      name: 'Codebase Intelligence (Full)',
      description:
        'Exhaustive conventions map for the active project. Use when you explicitly need the unbounded map instead of the bounded first-call surface.',
      mimeType: 'text/plain'
    }
  ];

  for (const project of listProjectDescriptors()) {
    resources.push({
      uri: buildProjectContextResourceUri(project.rootPath),
      name: `Codebase Intelligence (${project.label})`,
      description: `Project-scoped context for ${project.label}.`,
      mimeType: 'text/plain'
    });
    resources.push({
      uri: buildProjectFullContextResourceUri(project.rootPath),
      name: `Codebase Intelligence (Full) (${project.label})`,
      description: `Exhaustive project-scoped context for ${project.label}.`,
      mimeType: 'text/plain'
    });
  }

  return resources;
}

function buildProjectSelectionMessage(): string {
  const projects = listProjectDescriptors();
  if (projects.length === 0) {
    return [
      '# Codebase Workspace',
      '',
      'This MCP session is waiting for project context.',
      'If your host supports MCP roots, project discovery will begin after the client announces its workspace roots.',
      'Otherwise retry the tool call with `project` using an absolute project path, file path, or file:// URI.'
    ].join('\n');
  }

  const lines = [
    '# Codebase Workspace',
    '',
    'This MCP session is using client-announced roots as the workspace boundary.',
    'Automatic routing is only possible when one project is unambiguous or this session already has an active project.',
    'If the MCP client does not provide enough context, retry tool calls with `project` using a root path, subproject path, or file path.',
    '',
    'Available projects:',
    ''
  ];
  for (const project of projects) {
    const projectPathHint = project.relativePath
      ? `${project.relativePath} | ${project.rootPath}`
      : project.rootPath;
    lines.push(`- ${project.label} [${project.indexStatus}]`);
    lines.push(`  project: ${projectPathHint}`);
    lines.push(`  resource: ${buildProjectContextResourceUri(project.rootPath)}`);
    lines.push(`  full resource: ${buildProjectFullContextResourceUri(project.rootPath)}`);
  }
  lines.push('');
  lines.push('Recommended flow: retry the tool call with `project`.');
  return lines.join('\n');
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

function createProjectIndexer(
  project: ProjectState,
  options: Pick<IndexerOptions, 'incrementalOnly' | 'onProgress'> = {}
): CodebaseIndexer {
  const { runtimeOverrides } = project;
  const skipEmbedding = runtimeOverrides.skipEmbedding ?? bootstrapSkipEmbedding;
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

async function performIndexingOnce(
  project: ProjectState,
  incrementalOnly?: boolean
): Promise<'ready' | 'error'> {
  project.indexState.status = 'indexing';
  delete project.indexState.error;
  const mode = incrementalOnly ? 'incremental' : 'full';
  console.error(`Indexing (${mode}): ${project.rootPath}`);

  try {
    let lastLoggedProgress = { phase: '', percentage: -1 };
    const indexer = createProjectIndexer(project, {
      incrementalOnly,
      onProgress: (progress) => {
        // Only log when phase or percentage actually changes (prevents duplicate logs)
        const shouldLog =
          progress.phase !== lastLoggedProgress.phase ||
          (progress.percentage % 10 === 0 && progress.percentage !== lastLoggedProgress.percentage);

        if (shouldLog) {
          console.error(`[${progress.phase}] ${progress.percentage}%`);
          lastLoggedProgress = { phase: progress.phase, percentage: progress.percentage };
        }
      }
    });

    project.indexState.indexer = indexer;
    const stats = await indexer.index();

    project.indexState.lastIndexed = new Date();
    project.indexState.stats = stats;
    if (stats.buildId) project.observedBuildId = stats.buildId;

    console.error(formatIndexingCompleteLine(stats));
    return 'ready';
  } catch (error) {
    project.indexState.status = 'error';
    project.indexState.error = error instanceof Error ? error.message : String(error);
    console.error('Indexing failed:', project.indexState.error);
    return 'error';
  }
}

async function performIndexing(
  project: ProjectState,
  incrementalOnly?: boolean,
  skipEmbedding?: boolean,
  reconcileSources = false
): Promise<void> {
  const previousSkipEmbedding = project.runtimeOverrides.skipEmbedding;
  if (skipEmbedding !== undefined) project.runtimeOverrides.skipEmbedding = skipEmbedding;
  let nextMode = incrementalOnly;
  for (;;) {
    const changeRevision = project.autoRefresh.changeRevision;
    const result = await performIndexingOnce(project, nextMode);

    if (project.indexState.status === 'error' && skipEmbedding !== undefined) {
      if (previousSkipEmbedding === undefined) {
        delete project.runtimeOverrides.skipEmbedding;
      } else {
        project.runtimeOverrides.skipEmbedding = previousSkipEmbedding;
      }
    }

    if (result === 'error' || changeRevision === project.autoRefresh.changeRevision) {
      if (result === 'ready') project.autoRefresh.reset();
      project.indexState.status = result;
      if (result === 'ready' && !reconcileSources) {
        // Git memory extraction is optional and does not affect the index status.
        try {
          const gitMemories = await extractGitMemories(project.rootPath, project.paths.memory);
          if (gitMemories > 0) {
            console.error(
              `[git-memory] Extracted ${gitMemories} new memor${gitMemories === 1 ? 'y' : 'ies'} from git history`
            );
          }
        } catch {
          // Ignore failures in optional git memory extraction.
        }
      }
      return;
    }

    if (process.env.CODEBASE_CONTEXT_DEBUG) {
      console.error('[file-watcher] Running queued auto-refresh');
    }
    nextMode = true;
  }
}

async function shouldReindex(paths: ToolPaths): Promise<boolean> {
  try {
    await fs.access(await resolveIndexArtifact(path.dirname(paths.baseDir), 'index.json'));
    return false;
  } catch {
    return true;
  }
}

async function refreshDiscoveredProjectsForKnownRoots(): Promise<void> {
  clearDiscoveredProjectPaths();
  await Promise.all(
    getKnownRootPaths().map(async (rootPath) => {
      const candidates = await discoverProjectsWithinRoot(rootPath, {
        maxDepth: PROJECT_DISCOVERY_MAX_DEPTH
      });
      for (const candidate of candidates) {
        registerDiscoveredProjectPath(candidate.rootPath, 'subdirectory');
      }
    })
  );
}

async function validateClientRootEntries(
  rootEntries: Array<{ rootPath: string; label?: string }>
): Promise<Array<{ rootPath: string; label?: string }>> {
  const validatedRoots = await Promise.all(
    rootEntries.map(async (entry) => {
      try {
        const stats = await fs.stat(entry.rootPath);
        if (!stats.isDirectory()) {
          return undefined;
        }

        return entry;
      } catch {
        return undefined;
      }
    })
  );

  return validatedRoots.filter((entry): entry is { rootPath: string; label?: string } => !!entry);
}

async function refreshKnownRootsFromClient(): Promise<void> {
  await ensureMcpRuntimeLoaded();

  try {
    const { roots } = await server.listRoots();
    const fileRoots = await validateClientRootEntries(
      roots
        .map((root) => ({
          uri: root.uri,
          label: typeof root.name === 'string' && root.name.trim() ? root.name.trim() : undefined
        }))
        .filter((root) => root.uri.startsWith('file://'))
        .map((root) => ({
          rootPath: fileURLToPath(root.uri),
          label: root.label
        }))
    );

    clientRootsEnabled = fileRoots.length > 0;
    await syncKnownRoots(fileRoots);
  } catch {
    clientRootsEnabled = false;
    await syncKnownRoots(primaryRootPath ? [{ rootPath: primaryRootPath }] : []);
  }

  await refreshDiscoveredProjectsForKnownRoots();
}

async function resolveExplicitProjectSelection(selection: {
  project?: string;
  projectDirectory?: string;
}): Promise<ProjectResolution> {
  const explicitProject = selection.project ?? selection.projectDirectory;
  if (explicitProject) {
    const resolution = await resolveProjectSelector(explicitProject);
    if (!resolution.ok) {
      return resolution;
    }

    setActiveProject(resolution.project.rootPath);
    return resolution;
  }

  return {
    ok: false,
    response: buildProjectSelectionError('selection_required', 'No project selector was provided.')
  };
}

async function resolveProjectForTool(args: Record<string, unknown>): Promise<ProjectResolution> {
  const requestedProject = parseProjectSelector(args.project);
  const requestedProjectDirectory = parseProjectSelector(args.project_directory);

  if (requestedProject || requestedProjectDirectory) {
    return resolveExplicitProjectSelection({
      project: requestedProject,
      projectDirectory: requestedProjectDirectory
    });
  }

  const activeProject = activeProjectKey ? getTrackedRootPathByKey(activeProjectKey) : undefined;
  if (activeProject) {
    const project = getOrCreateProject(activeProject);
    return { ok: true, project };
  }

  const availableProjects = listProjectDescriptors();
  if (availableProjects.length === 0) {
    return {
      ok: false,
      response: buildProjectSelectionError(
        'selection_required',
        'No active project is available yet. Retry with project or wait for MCP roots to arrive.',
        {
          reason: clientRootsEnabled
            ? 'workspace_waiting_for_project_selection'
            : 'workspace_waiting_for_roots_or_project',
          nextAction: 'retry_with_project'
        }
      )
    };
  }

  if (availableProjects.length === 1) {
    const project = getOrCreateProject(availableProjects[0].rootPath);
    setActiveProject(project.rootPath);
    return { ok: true, project };
  }

  return {
    ok: false,
    response: buildProjectSelectionError(
      'selection_required',
      'Multiple projects are available and no active project could be inferred. Retry with project.',
      {
        reason: 'multiple_projects_configured_no_active_context',
        nextAction: 'retry_with_project'
      }
    )
  };
}

function resolveProjectForResource(): ProjectState | undefined {
  const activeProject = activeProjectKey ? getTrackedRootPathByKey(activeProjectKey) : undefined;
  if (activeProject) {
    return getOrCreateProject(activeProject);
  }

  const availableProjects = listProjectDescriptors();
  if (availableProjects.length !== 1) {
    return undefined;
  }

  const project = getOrCreateProject(availableProjects[0].rootPath);
  setActiveProject(project.rootPath);
  return project;
}

async function readProjectContext(project: ProjectState, full: boolean): Promise<string> {
  return withProjectIndex(project, false, async (blocked) => {
    if (blocked) return `# Codebase Intelligence\n\n${blocked.message}`;
    return full ? generateFullCodebaseIntelligence(project) : generateCodebaseIntelligence(project);
  });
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

    if (await shouldReindex(project.paths)) {
      void performIndexing(project);
    }
  })();
  await project.initPromise;
}

type IndexBlock = { status: 'indexing' | 'error'; message: string };
const buildingIndex: IndexBlock = {
  status: 'indexing',
  message: 'Index build in progress. Check indexing status, then retry.'
};
const checkingIndex: IndexBlock = {
  status: 'indexing',
  message: 'Checking the stored index against current sources. Check indexing status, then retry.'
};

function requireLiveWatcher(project: ProjectState, watcher: () => Promise<void>): void {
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

async function verifyPublishedIndex(
  project: ProjectState,
  watcher: () => Promise<void>,
  meta: IndexMeta
): Promise<IndexBlock | undefined> {
  const state = project.indexState;
  const recovering = state.status === 'error';
  const replacing =
    project.observedBuildId !== undefined && project.observedBuildId !== meta.buildId;
  const legacy = meta.artifacts.keywordIndex.path === KEYWORD_INDEX_FILENAME;
  let verificationPasses = 0;
  let changeRevision: number;
  let changedDuringVerification: boolean;
  let hasInputChanges: boolean;
  let incremental: boolean;
  let failure: string | undefined;

  do {
    verificationPasses++;
    changeRevision = project.autoRefresh.changeRevision;
    hasInputChanges = false;
    incremental = true;
    failure = undefined;
    try {
      if (recovering || replacing) {
        await validateIndexArtifacts(project.rootPath, meta);
        if (meta.artifacts.vectorDb.embeddingEnabled !== false) {
          assertEmbeddingRuntimeAvailable();
          assertStorageRuntimeAvailable();
        }
      }

      // Flat indexes retain their existing reader validation. They cannot establish
      // freshness for a replacement in a session that already saw a publication.
      if (legacy && (recovering || replacing)) {
        failure = 'The replacement index has no generation to verify.';
      } else if (!legacy) {
        hasInputChanges = await createProjectIndexer(project).hasStoredInputChanges(meta);
      }
    } catch (error) {
      if (!recovering && !replacing && error instanceof IndexCorruptedError) {
        hasInputChanges = true;
        incremental = false;
      } else {
        failure = error instanceof Error ? error.message : String(error);
      }
    }
    requireLiveWatcher(project, watcher);
    changedDuringVerification = changeRevision !== project.autoRefresh.changeRevision;
  } while (changedDuringVerification && verificationPasses < 3);

  project.observedBuildId = meta.buildId;
  if (!changedDuringVerification && (failure || (hasInputChanges && recovering))) {
    const reason = failure ?? 'The replacement index does not match the current project inputs.';
    const blocked =
      recovering || replacing
        ? reconnectAfterRepair(reason)
        : { status: 'error' as const, message: reason };
    delete project.verifiedIndex;
    state.status = 'error';
    state.error = blocked.message;
    return blocked;
  }
  if (changedDuringVerification || hasInputChanges) {
    delete project.verifiedIndex;
    if (state.status !== 'indexing') void performIndexing(project, incremental, undefined, true);
    return checkingIndex;
  }

  project.autoRefresh.reset();
  project.verifiedIndex = { buildId: meta.buildId, watcher, changeRevision };
  if (state.status !== 'indexing' && (recovering || replacing)) {
    delete state.error;
    delete state.indexer;
    delete state.stats;
    delete state.lastIndexed;
  }
  if (state.status === 'idle' || recovering) state.status = 'ready';
}

async function reconcileProjectIndex(
  project: ProjectState,
  watcher: () => Promise<void>,
  autoHealUnavailable: boolean
): Promise<IndexBlock | undefined> {
  while (project.freshnessCheck) await project.freshnessCheck.catch(() => undefined);
  requireLiveWatcher(project, watcher);

  const meta = currentIndexSnapshot(project.rootPath)?.meta;
  const state = project.indexState;
  if (!meta) {
    if (state.status === 'indexing') return buildingIndex;
    // The pinned absence prevents the tool's integrity gate from serving any index.
    // Let that gate trigger auto-heal while the project can still start a rebuild.
    if (project.observedBuildId && (!autoHealUnavailable || state.status === 'error')) {
      return reconnectAfterRepair(state.error ?? 'The published index could not be opened.');
    }
    return;
  }

  const proof = project.verifiedIndex;
  if (
    proof?.buildId === meta.buildId &&
    proof.watcher === watcher &&
    proof.changeRevision === project.autoRefresh.changeRevision
  ) {
    return;
  }
  if (project.observedBuildId === meta.buildId) {
    if (state.status === 'indexing') return checkingIndex;
    if (state.status === 'error') {
      return { status: 'error', message: state.error ?? 'Index verification failed.' };
    }
  }

  const check = verifyPublishedIndex(project, watcher, meta);
  project.freshnessCheck = check;
  try {
    return await check;
  } finally {
    delete project.freshnessCheck;
  }
}

async function withProjectIndex<T>(
  project: ProjectState,
  autoHealUnavailable: boolean,
  operation: (blocked: IndexBlock | undefined) => Promise<T>
): Promise<T> {
  rememberProjectPath(project.rootPath);
  await ensureProjectInitialized(project);
  const watcher = await ensureProjectWatcher(project, watcherDebounceMs);
  // Read the publication for every request. Verification and readers share this pin.
  return withAvailableIndexSnapshot(project.rootPath, async () =>
    operation(await reconcileProjectIndex(project, watcher, autoHealUnavailable))
  );
}

async function ensureProjectWatcher(
  project: ProjectState,
  debounceMs: number
): Promise<() => Promise<void>> {
  while (project.watcherClosePromise) await project.watcherClosePromise;
  const existing = project.stopWatcher;
  if (existing) {
    await project.watcherReady;
    requireLiveWatcher(project, existing);
    return existing;
  }

  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const closeWatcher = startFileWatcher({
    rootPath: project.rootPath,
    debounceMs,
    extraExtensions: project.runtimeOverrides.extraSourceExtensions,
    onReady: markReady,
    onError: () => {
      if (project.stopWatcher === stopWatcher) void stopProjectWatcher(project);
    },
    onChangeDetected: () => {
      if (project.stopWatcher === stopWatcher) project.autoRefresh.onFileChange(true);
    },
    onChanged: () => {
      if (project.stopWatcher !== stopWatcher) return;
      const { status } = project.indexState;
      const canRefresh = status === 'ready' || (status === 'error' && project.verifiedIndex);
      if (
        !canRefresh ||
        project.freshnessCheck ||
        !project.autoRefresh.consumeQueuedRefresh('ready')
      ) {
        return;
      }
      delete project.verifiedIndex;
      if (process.env.CODEBASE_CONTEXT_DEBUG) {
        console.error(
          `[file-watcher] Changes detected - incremental reindex starting: ${project.rootPath}`
        );
      }
      void performIndexing(project, true);
    }
  });
  const stopWatcher = () => {
    markReady();
    return closeWatcher();
  };
  project.stopWatcher = stopWatcher;
  project.watcherReady = ready;

  touchProject(project.rootPath);
  const watchedProjects = getAllProjects().filter((entry) => entry.stopWatcher);
  if (watchedProjects.length > MAX_WATCHED_PROJECTS) {
    const evictionCandidates = watchedProjects
      .filter((entry) => normalizeRootKey(entry.rootPath) !== activeProjectKey)
      .sort((a, b) => {
        const accessA = projectAccessOrder.get(normalizeRootKey(a.rootPath)) ?? 0;
        const accessB = projectAccessOrder.get(normalizeRootKey(b.rootPath)) ?? 0;
        return accessA - accessB;
      });

    const projectToEvict = evictionCandidates[0];
    if (projectToEvict) await stopProjectWatcher(projectToEvict);
  }

  await ready;
  requireLiveWatcher(project, stopWatcher);
  return stopWatcher;
}

function normalizeRuntimeExtensions(extensions?: string[]): string[] | undefined {
  if (!extensions?.length) {
    return undefined;
  }

  const normalized = Array.from(
    new Set(
      extensions
        .map((extension) => extension.trim().toLowerCase())
        .filter((extension) => extension.length > 0)
        .map((extension) => (extension.startsWith('.') ? extension : `.${extension}`))
    )
  );

  return normalized.length > 0 ? normalized : undefined;
}

function buildProjectRuntimeOverrides(projectConfig: ProjectConfig): ProjectRuntimeOverrides {
  const runtimeOverrides: ProjectRuntimeOverrides = {};

  if ((bootstrapSkipEmbedding ?? projectConfig.skipEmbedding) !== undefined) {
    runtimeOverrides.skipEmbedding = bootstrapSkipEmbedding ?? projectConfig.skipEmbedding;
  }

  if (projectConfig.excludePatterns?.length) {
    runtimeOverrides.extraExcludePatterns = [...projectConfig.excludePatterns];
  }

  if (projectConfig.parsing) {
    runtimeOverrides.parsing = projectConfig.parsing;
  }

  if (projectConfig.analyzerHints?.analyzer) {
    runtimeOverrides.preferredAnalyzer = projectConfig.analyzerHints.analyzer.trim();
  }

  const extraSourceExtensions = normalizeRuntimeExtensions(projectConfig.analyzerHints?.extensions);
  if (extraSourceExtensions) {
    runtimeOverrides.extraSourceExtensions = extraSourceExtensions;
  }

  return runtimeOverrides;
}

async function applyServerConfig(
  serverConfig: Awaited<ReturnType<typeof loadServerConfig>>
): Promise<void> {
  for (const proj of serverConfig?.projects ?? []) {
    try {
      const stats = await fs.stat(proj.root);
      if (!stats.isDirectory()) {
        console.error(`[config] Skipping non-directory project root: ${proj.root}`);
        continue;
      }
      const rootKey = normalizeRootKey(proj.root);
      configRoots.set(rootKey, { rootPath: proj.root });
      registerKnownRoot(proj.root);
      const runtimeOverrides = buildProjectRuntimeOverrides(proj);
      const project = getOrCreateProject(proj.root);
      project.runtimeOverrides = runtimeOverrides;
    } catch {
      console.error(`[config] Skipping inaccessible project root: ${proj.root}`);
    }
  }
}

async function main() {
  await ensureMcpRuntimeLoaded();

  const serverConfig = await loadServerConfig();
  await applyServerConfig(serverConfig);

  if (primaryRootPath) {
    // Validate bootstrap root path exists and is a directory when explicitly configured.
    try {
      const stats = await fs.stat(primaryRootPath);
      if (!stats.isDirectory()) {
        console.error(`ERROR: Root path is not a directory: ${primaryRootPath}`);
        console.error(`Please specify a valid project directory.`);
        process.exit(1);
      }
    } catch (_error) {
      console.error(`ERROR: Root path does not exist: ${primaryRootPath}`);
      console.error(`Please specify a valid project directory.`);
      process.exit(1);
    }
  }

  // Server startup banner (guarded to avoid stderr during MCP STDIO handshake)
  if (process.env.CODEBASE_CONTEXT_DEBUG) {
    console.error('[DEBUG] Codebase Context MCP Server');
    console.error(
      primaryRootPath
        ? `[DEBUG] Bootstrap root: ${primaryRootPath}`
        : '[DEBUG] Bootstrap root: <workspace-awaiting>'
    );
    console.error(
      `[DEBUG] Analyzers: ${analyzerRegistry
        .getAll()
        .map((a) => a.name)
        .join(', ')}`
    );
  }

  // Check for package.json to confirm it's a project root (guarded to avoid stderr during handshake)
  if (process.env.CODEBASE_CONTEXT_DEBUG && primaryRootPath) {
    try {
      await fs.access(path.join(primaryRootPath, 'package.json'));
      console.error(`[DEBUG] Project detected: ${path.basename(primaryRootPath)}`);
    } catch {
      console.error(`[DEBUG] WARNING: No package.json found. This may not be a project root.`);
    }
  }

  // Parent death guard — catches SIGKILL, crashes, terminal close on ALL platforms.
  // process.kill(pid, 0) throws ESRCH when the process no longer exists.
  const parentPid = process.ppid;
  if (parentPid > 1) {
    const parentGuard = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch (err: unknown) {
        // ESRCH = process gone → exit. EPERM = process alive, different UID → ignore.
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          process.exit(0);
        }
      }
    }, 5_000);
    parentGuard.unref();
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // ── Cleanup guards (normal MCP lifecycle) ──────────────────────────────────
  let shuttingDown = false;
  let idleTimer: NodeJS.Timeout | undefined;
  let activeSessionWork = 0;
  let mcpClientInitialized = false;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const shutdown = (code: number) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    clearIdleTimer();
    void stopAllProjectWatchers().then(
      () => process.exit(code),
      (error: unknown) => {
        console.error('[file-watcher] Shutdown cleanup failed:', error);
        process.exit(code);
      }
    );
  };

  const scheduleIdleShutdown = () => {
    clearIdleTimer();
    if (!mcpClientInitialized || STDIO_IDLE_TIMEOUT_MS <= 0 || activeSessionWork > 0) {
      return;
    }

    idleTimer = setTimeout(() => {
      if (!mcpClientInitialized || activeSessionWork > 0) {
        return;
      }

      console.error(
        `No MCP activity for ${Math.round(STDIO_IDLE_TIMEOUT_MS / 1000)}s after initialize - exiting idle stdio session.`
      );
      shutdown(0);
    }, STDIO_IDLE_TIMEOUT_MS);
    idleTimer.unref();
  };

  noteSessionActivity = () => {
    scheduleIdleShutdown();
  };
  beginTrackedSessionWork = () => {
    activeSessionWork += 1;
    clearIdleTimer();
  };
  endTrackedSessionWork = () => {
    activeSessionWork = Math.max(0, activeSessionWork - 1);
    scheduleIdleShutdown();
  };

  process.once('exit', () => {
    void stopAllProjectWatchers().catch((error: unknown) => {
      console.error('[file-watcher] Exit cleanup failed:', error);
    });
  });
  process.once('SIGINT', () => {
    shutdown(0);
  });
  process.once('SIGTERM', () => {
    shutdown(0);
  });
  process.once('SIGHUP', () => {
    shutdown(0);
  });

  process.stdin.on('end', () => shutdown(0));
  process.stdin.on('close', () => shutdown(0));
  process.stdin.on('error', () => shutdown(0));
  server.onclose = () => shutdown(0);

  // ── Zombie process prevention ──────────────────────────────────────────────
  // If no MCP client sends an `initialize` message within 30 seconds, this
  // process was started incorrectly (e.g. `npx codebase-context <path>` from
  // a shell or AI agent without a subcommand). Exit cleanly to avoid a zombie.
  const HANDSHAKE_TIMEOUT_MS =
    Number.parseInt(process.env.CODEBASE_CONTEXT_HANDSHAKE_TIMEOUT_MS ?? '', 10) || 30_000;

  const handshakeTimer = setTimeout(() => {
    if (!mcpClientInitialized) {
      console.error(
        'No MCP client connected within ' +
          Math.round(HANDSHAKE_TIMEOUT_MS / 1000) +
          's - exiting.\n' +
          'If you meant to use CLI commands:\n' +
          '  npx codebase-context memory list\n' +
          '  npx codebase-context search --query "..."\n' +
          '  npx codebase-context --help'
      );
      shutdown(1);
    }
  }, HANDSHAKE_TIMEOUT_MS);
  handshakeTimer.unref();

  // ── Deferred project initialization ────────────────────────────────────────
  // Don't start CPU-heavy indexing or file-watchers until the MCP handshake
  // completes. A misfire (no real client) consumes near-zero resources during
  // the timeout window and exits cleanly.
  server.oninitialized = async () => {
    mcpClientInitialized = true;
    clearTimeout(handshakeTimer);
    scheduleIdleShutdown();

    if (process.env.CODEBASE_CONTEXT_DEBUG) console.error('[DEBUG] Server ready');

    try {
      await refreshKnownRootsFromClient();

      const startupRoots = getKnownRootPaths();
      if (startupRoots.length === 1) {
        // Build missing indexes now. Existing indexes are checked when the project is first used.
        await ensureProjectInitialized(getOrCreateProject(startupRoots[0]));
        setActiveProject(startupRoots[0]);
      }
    } catch (error) {
      console.error('[codebase-context] Project initialization failed:', error);
    }
  };

  // Subscribe to root changes (lightweight — no project init cost)
  server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    noteSessionActivity();
    try {
      await refreshKnownRootsFromClient();
    } catch {
      /* best-effort */
    } finally {
      noteSessionActivity();
    }
  });
}

// Export server components for programmatic use
export { server, refreshKnownRootsFromClient, resolveRootPath, shouldReindex, TOOLS, PKG_VERSION };
export { performIndexing };

/**
 * Start the server in HTTP mode.
 * Each connecting MCP client gets its own Server+Transport pair,
 * sharing the same module-level project state.
 */
async function startHttp(explicitPort?: number): Promise<void> {
  await ensureMcpRuntimeLoaded();

  const serverConfig = await loadServerConfig();
  await applyServerConfig(serverConfig);

  // Port resolution priority: CLI flag > env var > config file > built-in default (3100)
  const portFromEnv = process.env.CODEBASE_CONTEXT_PORT
    ? Number.parseInt(process.env.CODEBASE_CONTEXT_PORT, 10)
    : undefined;
  const resolvedEnvPort = portFromEnv && Number.isFinite(portFromEnv) ? portFromEnv : undefined;
  const port = explicitPort ?? resolvedEnvPort ?? serverConfig?.server?.port ?? 3100;
  const host = serverConfig?.server?.host ?? '127.0.0.1';

  // Validate bootstrap root the same way main() does
  if (primaryRootPath) {
    try {
      const stats = await fs.stat(primaryRootPath);
      if (!stats.isDirectory()) {
        console.error(`ERROR: Root path is not a directory: ${primaryRootPath}`);
        process.exit(1);
      }
    } catch {
      console.error(`ERROR: Root path does not exist: ${primaryRootPath}`);
      process.exit(1);
    }
  }

  const handle = await startHttpServer({
    name: 'codebase-context',
    version: PKG_VERSION,
    port,
    host,
    registerHandlers,
    onSessionReady: (sessionServer) => {
      // Per-session roots change handler
      sessionServer.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
        try {
          await refreshKnownRootsFromClient();
        } catch {
          /* best-effort */
        }
      });
    }
  });

  // Register cleanup — no parent death guard or stdin listeners in HTTP mode
  const shutdown = async () => {
    console.error('[HTTP] Shutting down...');
    await stopAllProjectWatchers();
    await handle.close();
    process.exit(0);
  };

  process.once(
    'SIGINT',
    () =>
      void shutdown().catch((error: unknown) => {
        console.error('[HTTP] Shutdown failed:', error);
      })
  );
  process.once(
    'SIGTERM',
    () =>
      void shutdown().catch((error: unknown) => {
        console.error('[HTTP] Shutdown failed:', error);
      })
  );
  process.once('exit', () => {
    void stopAllProjectWatchers().catch((error: unknown) => {
      console.error('[file-watcher] Exit cleanup failed:', error);
    });
  });

  // If a bootstrap root was provided, auto-init it
  if (primaryRootPath) {
    registerKnownRoot(primaryRootPath);
    await refreshDiscoveredProjectsForKnownRoots();
    const startupRoots = getKnownRootPaths();
    if (startupRoots.length === 1) {
      await withProjectIndex(getOrCreateProject(startupRoots[0]), false, async () => undefined);
      setActiveProject(startupRoots[0]);
    }
  }
}

if (!isDirectCliSubcommand) {
  await ensureMcpRuntimeLoaded();
}

if (isDirectRun) {
  const subcommand = process.argv[2];
  if (subcommand === '--version' || subcommand === '-v') {
    console.log(PKG_VERSION);
    process.exit(0);
  } else if (isCliCommand(subcommand) || subcommand === 'help' || subcommand === '--help') {
    handleCliCommand(process.argv.slice(2)).catch((error) => {
      console.error('Error:', error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
  } else {
    // Detect HTTP mode from flags or env vars
    const httpFlag = process.argv.includes('--http') || process.env.CODEBASE_CONTEXT_HTTP === '1';

    if (httpFlag) {
      // Extract only the CLI flag value. Env var, config, and default
      // are resolved inside startHttp() in priority order: flag > env > config > 3100.
      const explicitPort = httpPortFlagOrExit(process.argv);

      startHttp(explicitPort).catch((error) => {
        console.error('Fatal:', error);
        process.exit(1);
      });
    } else {
      main().catch((error) => {
        console.error('Fatal:', error);
        process.exit(1);
      });
    }
  }
}
