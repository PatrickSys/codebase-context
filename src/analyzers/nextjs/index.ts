import { promises as fs } from 'fs';
import path from 'path';
import { parse, type TSESTree } from '@typescript-eslint/typescript-estree';
import type {
  AnalysisResult,
  CodeChunk,
  CodeComponent,
  CodebaseMetadata,
  ExportStatement,
  FrameworkAnalyzer,
  ImportStatement
} from '../../types/index.js';
import { createChunksFromCode } from '../../utils/chunking.js';
import { categorizeDependency } from '../../utils/dependency-detection.js';
import {
  createEmptyStatistics,
  isFileNotFoundError,
  loadAnalyzerIndexStatistics,
  normalizeAnalyzerVersion,
  readAnalyzerPackageInfo
} from '../shared/metadata.js';

type DetectedPattern = { category: string; name: string };
type NextRouter = 'app' | 'pages' | 'proxy' | 'unknown';
type NextRouteKind =
  | 'page'
  | 'layout'
  | 'route'
  | 'metadata'
  | 'api'
  | 'loading'
  | 'error'
  | 'not-found'
  | 'template'
  | 'default'
  | 'forbidden'
  | 'unauthorized'
  | 'proxy'
  | 'unknown';

const APP_ROUTE_FILE_KINDS: Readonly<Record<string, NextRouteKind>> = {
  page: 'page',
  layout: 'layout',
  route: 'route',
  loading: 'loading',
  error: 'error',
  'global-error': 'error',
  'not-found': 'not-found',
  template: 'template',
  default: 'default',
  forbidden: 'forbidden',
  unauthorized: 'unauthorized'
};

type AppMetadataFile =
  | { kind: 'root'; suffix: '.txt' | '.webmanifest' }
  | { kind: 'sitemap' }
  | { kind: 'image' };

const APP_METADATA_FILES: ReadonlyMap<string, AppMetadataFile> = new Map<string, AppMetadataFile>([
  ['robots', { kind: 'root', suffix: '.txt' }],
  ['manifest', { kind: 'root', suffix: '.webmanifest' }],
  ['sitemap', { kind: 'sitemap' }],
  ['opengraph-image', { kind: 'image' }],
  ['twitter-image', { kind: 'image' }],
  ['icon', { kind: 'image' }],
  ['apple-icon', { kind: 'image' }]
]);

interface NextRoutingInfo {
  router: NextRouter;
  kind: NextRouteKind;
  routePath: string | null;
  isClientComponent: boolean;
  hasMetadata: boolean;
}

export class NextJsAnalyzer implements FrameworkAnalyzer {
  readonly name = 'nextjs';
  readonly version = '1.0.0';
  readonly supportedExtensions = ['.tsx', '.jsx', '.ts', '.js', '.mjs', '.cjs', '.mts', '.cts'];
  readonly priority = 90;

  canAnalyze(filePath: string, content?: string): boolean {
    const extension = path.extname(filePath).toLowerCase();
    if (!this.supportedExtensions.includes(extension)) {
      return false;
    }

    if (isSvelteKitRouteFile(filePath)) {
      return false;
    }

    if (isProxyFile(filePath)) {
      return true;
    }

    if (matchesNextAppRouterConvention(filePath)) {
      return true;
    }

    if (isInPagesRouter(filePath)) {
      return true;
    }

    return Boolean(
      content && (/\bfrom\s+['"]next\//.test(content) || /\bfrom\s+['"]next['"]/.test(content))
    );
  }

  async analyze(filePath: string, content: string): Promise<AnalysisResult> {
    const extension = path.extname(filePath).toLowerCase();
    const language =
      extension === '.ts' || extension === '.tsx' || extension === '.mts' || extension === '.cts'
        ? 'typescript'
        : 'javascript';
    const relativePath = path.relative(process.cwd(), filePath);

    const imports: ImportStatement[] = [];
    const exports: ExportStatement[] = [];
    const dependencyNames = new Set<string>();
    const components: CodeComponent[] = [];
    const detectedPatterns: DetectedPattern[] = [];

    let program: ReturnType<typeof parse> | undefined;
    try {
      program = parse(content, {
        loc: true,
        range: true,
        comment: true,
        jsx: extension.includes('x'),
        sourceType: 'module'
      });
    } catch (error) {
      console.warn(`Failed to parse Next.js file ${filePath}:`, error);
    }

    if (program) {
      for (const statement of program.body) {
        if (statement.type === 'ImportDeclaration' && typeof statement.source.value === 'string') {
          const source = statement.source.value;
          imports.push({
            source,
            imports: statement.specifiers.map(getImportSpecifierName),
            isDefault: statement.specifiers.some(
              (specifier) => specifier.type === 'ImportDefaultSpecifier'
            ),
            isDynamic: false,
            line: statement.loc?.start.line
          });
          if (!source.startsWith('.') && !source.startsWith('/')) {
            dependencyNames.add(getPackageName(source));
          }
        }

        appendExports(exports, statement);
      }
    }

    const exportNames =
      program?.body.some(
        (statement) =>
          statement.type === 'ExportAllDeclaration' &&
          !statement.exported &&
          statement.exportKind !== 'type'
      ) || !program
        ? undefined
        : exports.map((item) => item.name);
    const routing = analyzeRouting(filePath, content, exportNames);

    if (routing.router === 'app') {
      detectedPatterns.push({ category: 'routing', name: 'Next.js App Router' });
    }
    if (routing.router === 'pages') {
      detectedPatterns.push({ category: 'routing', name: 'Next.js Pages Router' });
    }
    if (routing.isClientComponent) {
      detectedPatterns.push({ category: 'componentStyle', name: '"use client"' });
    }
    if (routing.kind === 'route') {
      detectedPatterns.push({ category: 'routing', name: 'Route Handler' });
    }
    if (routing.kind === 'api') {
      detectedPatterns.push({ category: 'routing', name: 'API Route' });
    }
    if (routing.kind === 'proxy') {
      detectedPatterns.push({ category: 'routing', name: 'Proxy' });
    }
    if (routing.hasMetadata || routing.kind === 'metadata') {
      detectedPatterns.push({ category: 'metadata', name: 'Next.js metadata' });
    }

    if (program && routing.kind !== 'unknown') {
      components.push({
        name: routing.routePath || path.basename(filePath),
        type: 'module',
        componentType: routing.kind,
        startLine: 1,
        endLine: content.split('\n').length,
        metadata: {
          nextjs: routing
        }
      });
    }

    const chunks = await createChunksFromCode(
      content,
      filePath,
      relativePath,
      language,
      components,
      {
        framework: 'nextjs',
        detectedPatterns,
        nextjs: routing
      }
    );

    return {
      filePath,
      language,
      framework: 'nextjs',
      components,
      imports,
      exports,
      dependencies: Array.from(dependencyNames)
        .sort()
        .map((name) => ({
          name,
          category: categorizeDependency(name)
        })),
      metadata: {
        analyzer: this.name,
        nextjs: routing,
        detectedPatterns
      },
      chunks
    };
  }

  async detectCodebaseMetadata(rootPath: string): Promise<CodebaseMetadata> {
    const metadata: CodebaseMetadata = {
      name: path.basename(rootPath),
      rootPath,
      languages: [],
      dependencies: [],
      architecture: {
        type: 'feature-based',
        layers: createEmptyStatistics().componentsByLayer,
        patterns: []
      },
      styleGuides: [],
      documentation: [],
      projectStructure: {
        type: 'single-app'
      },
      statistics: createEmptyStatistics(),
      customMetadata: {}
    };

    try {
      const packageInfo = await readAnalyzerPackageInfo(rootPath);
      const routerPresence = await detectRouterPresence(rootPath);
      metadata.name = packageInfo.projectName;
      metadata.dependencies = Object.entries(packageInfo.allDependencies).map(
        ([name, version]) => ({
          name,
          version,
          category: categorizeDependency(name)
        })
      );

      // Collect evidence indicators before claiming framework.
      const indicators: string[] = [];
      if (packageInfo.allDependencies.next) indicators.push('dep:next');
      if (packageInfo.allDependencies.react) indicators.push('dep:react');
      if (packageInfo.allDependencies['react-dom']) indicators.push('dep:react-dom');
      if (routerPresence.hasAppRouter) indicators.push('disk:app-router');
      if (routerPresence.hasPagesRouter) indicators.push('disk:pages-router');
      const nextConfigCandidates = [
        path.join(rootPath, 'next.config.js'),
        path.join(rootPath, 'next.config.ts'),
        path.join(rootPath, 'next.config.mjs'),
        path.join(rootPath, 'next.config.cjs')
      ];
      if (await anyExists(nextConfigCandidates)) indicators.push('disk:next-config');

      // Only claim Next.js when the next package is an actual dependency.
      if (indicators.includes('dep:next')) {
        metadata.framework = {
          name: 'Next.js',
          version: normalizeAnalyzerVersion(packageInfo.allDependencies.next),
          type: 'nextjs',
          variant: getFrameworkVariant(routerPresence),
          stateManagement: detectDependencyList(packageInfo.allDependencies, [
            ['@reduxjs/toolkit', 'redux'],
            ['redux', 'redux'],
            ['zustand', 'zustand'],
            ['jotai', 'jotai'],
            ['recoil', 'recoil'],
            ['mobx', 'mobx']
          ]),
          uiLibraries: detectDependencyList(packageInfo.allDependencies, [
            ['tailwindcss', 'Tailwind'],
            ['@mui/material', 'MUI'],
            ['styled-components', 'styled-components'],
            ['@radix-ui/react-slot', 'Radix UI']
          ]),
          testingFrameworks: detectDependencyList(packageInfo.allDependencies, [
            ['vitest', 'Vitest'],
            ['jest', 'Jest'],
            ['@testing-library/react', 'Testing Library'],
            ['playwright', 'Playwright'],
            ['cypress', 'Cypress']
          ]),
          indicators
        };
      }
      metadata.customMetadata = {
        nextjs: routerPresence
      };
    } catch (error) {
      if (!isFileNotFoundError(error)) {
        console.warn('Failed to read Next.js project metadata:', error);
      }
    }

    metadata.statistics = await loadAnalyzerIndexStatistics(rootPath);
    return metadata;
  }

  summarize(chunk: CodeChunk): string {
    const nextMetadata =
      typeof chunk.metadata.nextjs === 'object' && chunk.metadata.nextjs
        ? (chunk.metadata.nextjs as Partial<NextRoutingInfo>)
        : undefined;

    if (nextMetadata?.kind && nextMetadata.routePath) {
      const componentMode = nextMetadata.isClientComponent ? 'client' : 'server';
      return `Next.js ${nextMetadata.kind} for "${nextMetadata.routePath}" (${nextMetadata.router || 'unknown'}, ${componentMode}).`;
    }

    return `Next.js code in ${path.basename(chunk.filePath)}: lines ${chunk.startLine}-${chunk.endLine}.`;
  }
}

function analyzeRouting(
  filePath: string,
  content: string,
  exportNames: readonly string[] | undefined
): NextRoutingInfo {
  const normalizedPath = filePath.replace(/\\/g, '/');
  const baseName = path.basename(normalizedPath, path.extname(normalizedPath));
  const router: NextRouter = isProxyFile(filePath)
    ? 'proxy'
    : isInAppRouter(filePath)
      ? 'app'
      : isInPagesRouter(filePath)
        ? 'pages'
        : 'unknown';

  const metadataFile = router === 'app' ? APP_METADATA_FILES.get(baseName) : undefined;
  const routePath =
    router === 'app' || router === 'pages'
      ? computeRoutePath(router, normalizedPath, metadataFile, exportNames)
      : null;

  let kind: NextRouteKind = 'unknown';
  if (router === 'proxy') {
    kind = 'proxy';
  } else if (router === 'app') {
    kind = metadataFile
      ? routePath
        ? 'route'
        : 'metadata'
      : (getAppRouteFileKind(baseName) ?? 'unknown');
  } else if (router === 'pages') {
    if (normalizedPath.includes('/pages/api/') || normalizedPath.includes('/src/pages/api/')) {
      kind = 'api';
    } else if (!isPagesSystemFile(baseName)) {
      kind = 'page';
    }
  }

  return {
    router,
    kind,
    routePath,
    isClientComponent: hasUseClientDirective(content),
    hasMetadata:
      /\bexport\s+(?:const|async\s+function|function)\s+(metadata|generateMetadata)\b/.test(content)
  };
}

function isSvelteKitRouteFile(filePath: string): boolean {
  const baseName = path.basename(filePath, path.extname(filePath));
  return baseName.startsWith('+');
}

function matchesNextAppRouterConvention(filePath: string): boolean {
  if (!isInAppRouter(filePath)) {
    return false;
  }
  const baseName = path.basename(filePath, path.extname(filePath));
  return getAppRouteFileKind(baseName) !== null || APP_METADATA_FILES.has(baseName);
}

function isInAppRouter(filePath: string): boolean {
  return /(^|\/)app\//.test(filePath.replace(/\\/g, '/'));
}

function isInPagesRouter(filePath: string): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/');
  // app/pages can contain Nuxt pages or be a segment of the App Router.
  return /(^|\/)pages\//.test(normalizedPath) && !/(^|\/)app\/pages\//.test(normalizedPath);
}

function computeRoutePath(
  router: Extract<NextRouter, 'app' | 'pages'>,
  normalizedFilePath: string,
  metadataFile: AppMetadataFile | undefined,
  exportNames: readonly string[] | undefined
): string | null {
  const pathSegments = normalizedFilePath.split('/').filter(Boolean);
  const routerDirectory = router === 'app' ? 'app' : 'pages';
  const routerIndex = pathSegments.lastIndexOf(routerDirectory);
  if (routerIndex < 0) {
    return null;
  }

  const routeSegments = pathSegments.slice(routerIndex + 1);
  const fileName = routeSegments.pop();
  if (!fileName) {
    return '/';
  }

  const baseName = path.basename(fileName, path.extname(fileName));
  if (metadataFile) {
    return computeMetadataRoutePath(routeSegments, baseName, metadataFile, exportNames);
  }
  if (router === 'pages' && isPagesSystemFile(baseName)) {
    return null;
  }
  if (router === 'pages' && baseName !== 'index') {
    routeSegments.push(baseName);
  }

  const cleanedSegments = routeSegments
    .filter((segment) => !isAppRoutingSegment(segment))
    .map((segment) => (segment === 'index' ? '' : segment))
    .filter((segment) => segment.length > 0);

  const route = `/${cleanedSegments.join('/')}`;
  return route === '/' ? '/' : route.replace(/\/+/g, '/');
}

function computeMetadataRoutePath(
  routeSegments: string[],
  baseName: string,
  metadataFile: AppMetadataFile,
  exportNames: readonly string[] | undefined
): string | null {
  if (metadataFile.kind === 'root') {
    return routeSegments.length === 0 ? `/${baseName}${metadataFile.suffix}` : null;
  }

  const generator = metadataFile.kind === 'sitemap' ? 'generateSitemaps' : 'generateImageMetadata';
  if (!exportNames || exportNames.includes(generator)) {
    return null;
  }

  const urlSegments = routeSegments.filter((segment) => !isAppRoutingSegment(segment));
  // Next adds a hash to image paths under route groups and parallel slots.
  if (metadataFile.kind === 'image' && urlSegments.length !== routeSegments.length) {
    return null;
  }

  const endpoint = metadataFile.kind === 'sitemap' ? `${baseName}.xml` : baseName;
  return `/${[...urlSegments, endpoint].join('/')}`;
}

function isAppRoutingSegment(segment: string): boolean {
  return segment.startsWith('(') || segment.startsWith('@');
}

function hasUseClientDirective(content: string): boolean {
  return /^\s*(['"])use client\1\s*;?/.test(content);
}

function isPagesSystemFile(baseName: string): boolean {
  return ['_app', '_document', '_error', '_middleware'].includes(baseName);
}

function getAppRouteFileKind(baseName: string): NextRouteKind | null {
  return Object.hasOwn(APP_ROUTE_FILE_KINDS, baseName) ? APP_ROUTE_FILE_KINDS[baseName] : null;
}

function isProxyFile(filePath: string): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/');
  return /(^|\/)(src\/)?proxy\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/.test(normalizedPath);
}

async function detectRouterPresence(
  rootPath: string
): Promise<{ hasAppRouter: boolean; hasPagesRouter: boolean }> {
  const appCandidates = [path.join(rootPath, 'app'), path.join(rootPath, 'src', 'app')];
  const pagesCandidates = [path.join(rootPath, 'pages'), path.join(rootPath, 'src', 'pages')];

  return {
    hasAppRouter: await anyExists(appCandidates),
    hasPagesRouter: await anyExists(pagesCandidates)
  };
}

async function anyExists(paths: string[]): Promise<boolean> {
  for (const candidatePath of paths) {
    try {
      await fs.stat(candidatePath);
      return true;
    } catch {
      // Continue checking remaining candidates.
    }
  }

  return false;
}

function getFrameworkVariant(routerPresence: {
  hasAppRouter: boolean;
  hasPagesRouter: boolean;
}): string {
  if (routerPresence.hasAppRouter && routerPresence.hasPagesRouter) {
    return 'hybrid';
  }
  if (routerPresence.hasAppRouter) {
    return 'app-router';
  }
  if (routerPresence.hasPagesRouter) {
    return 'pages-router';
  }
  return 'unknown';
}

function detectDependencyList(
  allDependencies: Record<string, string>,
  candidates: ReadonlyArray<readonly [string, string]>
): string[] {
  return candidates
    .filter(([dependencyName]) => Boolean(allDependencies[dependencyName]))
    .map(([, label]) => label);
}

function appendExports(exports: ExportStatement[], statement: TSESTree.Statement): void {
  if (statement.type === 'ExportNamedDeclaration') {
    const declaration = statement.declaration;
    if (declaration?.type === 'FunctionDeclaration' && declaration.id) {
      exports.push({ name: declaration.id.name, isDefault: false, type: 'function' });
      return;
    }
    if (declaration?.type === 'ClassDeclaration' && declaration.id) {
      exports.push({ name: declaration.id.name, isDefault: false, type: 'class' });
      return;
    }
    if (declaration?.type === 'VariableDeclaration') {
      for (const declarator of declaration.declarations) {
        if (declarator.id.type === 'Identifier') {
          exports.push({ name: declarator.id.name, isDefault: false, type: 'variable' });
        }
      }
      return;
    }
    for (const specifier of statement.specifiers) {
      const name =
        'value' in specifier.exported ? String(specifier.exported.value) : specifier.exported.name;
      exports.push({ name, isDefault: false, type: 're-export' });
    }
    return;
  }

  if (statement.type === 'ExportDefaultDeclaration') {
    exports.push({ name: 'default', isDefault: true, type: 'default' });
  }
}

function getImportSpecifierName(specifier: TSESTree.ImportClause): string {
  if (specifier.type === 'ImportDefaultSpecifier') {
    return 'default';
  }
  if (specifier.type === 'ImportNamespaceSpecifier') {
    return '*';
  }
  return 'value' in specifier.imported ? String(specifier.imported.value) : specifier.imported.name;
}

function getPackageName(importSource: string): string {
  if (importSource.startsWith('@')) {
    const [scope, name] = importSource.split('/');
    return name ? `${scope}/${name}` : importSource;
  }
  return importSource.split('/')[0] || importSource;
}
