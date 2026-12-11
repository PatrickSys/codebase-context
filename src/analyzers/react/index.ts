import path from 'path';
import { promises as fs } from 'fs';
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

const BUILTIN_HOOKS = new Set([
  'useState',
  'useEffect',
  'useMemo',
  'useCallback',
  'useReducer',
  'useRef',
  'useContext',
  'useLayoutEffect',
  'useImperativeHandle',
  'useDebugValue',
  'useDeferredValue',
  'useTransition',
  'useId',
  'useSyncExternalStore',
  'useInsertionEffect',
  'useActionState',
  'useOptimistic',
  'useFormStatus'
]);

const REACT_LIBRARY_SIGNALS: ReadonlyArray<{
  source: string;
  category: string;
  name: string;
}> = [
  { source: 'react-hook-form', category: 'forms', name: 'react-hook-form' },
  { source: 'zod', category: 'validation', name: 'zod' },
  { source: '@tanstack/react-query', category: 'data', name: 'tanstack-query' },
  { source: '@reduxjs/toolkit', category: 'stateManagement', name: 'redux-toolkit' },
  { source: 'tailwindcss', category: 'styling', name: 'tailwind' }
];

interface ReactAstSummary {
  components: CodeComponent[];
  builtinHooksUsed: string[];
  customHooks: string[];
  usesContext: boolean;
  /** Reads a context (useContext) or provides one (<X.Provider>): React's injection points. */
  injectsContext: boolean;
  usesMemoization: boolean;
  usesSuspense: boolean;
  usesActionState: boolean;
  usesOptimistic: boolean;
  usesFormStatus: boolean;
}

export class ReactAnalyzer implements FrameworkAnalyzer {
  readonly name = 'react';
  readonly version = '1.0.0';
  readonly supportedExtensions = ['.tsx', '.jsx', '.ts', '.js', '.mjs', '.cjs', '.mts', '.cts'];
  readonly priority = 80;

  canAnalyze(filePath: string, content?: string): boolean {
    const extension = path.extname(filePath).toLowerCase();
    if (!this.supportedExtensions.includes(extension)) {
      return false;
    }

    if (extension === '.tsx' || extension === '.jsx') {
      return true;
    }

    if (!content) {
      return false;
    }

    const hasReactMarker =
      /\bfrom\s+['"]react['"]/.test(content) ||
      /\brequire\(\s*['"]react['"]\s*\)/.test(content) ||
      /\bReact\.createElement\b/.test(content);
    if (hasReactMarker) {
      return true;
    }

    // TypeScript JSX requires .tsx. Plain TypeScript angle brackets also
    // start generics and type assertions, so they cannot identify React.
    if (extension === '.ts' || extension === '.mts' || extension === '.cts') {
      return false;
    }

    return /<[A-Za-z][^>]*>/.test(content);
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
    const importSources = new Set<string>();
    const reactUseBindings = new Set<string>();
    const detectedPatterns: DetectedPattern[] = [];
    let components: CodeComponent[] = [];

    try {
      const program = parse(content, {
        loc: true,
        range: true,
        comment: true,
        jsx: extension.includes('x'),
        sourceType: 'module'
      });

      for (const statement of program.body) {
        if (statement.type === 'ImportDeclaration' && typeof statement.source.value === 'string') {
          const source = statement.source.value;
          importSources.add(getPackageName(source));
          if (source === 'react') {
            addReactUseBindings(reactUseBindings, statement.specifiers);
          }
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

      const contextBindings = await collectContextBindings(program, filePath);
      const summary = summarizeReactProgram(program, reactUseBindings, contextBindings);
      components = summary.components;

      if (summary.usesContext) {
        detectedPatterns.push({ category: 'stateManagement', name: 'React Context' });
      }
      if (summary.injectsContext) {
        // Context is React's dependency injection: providers supply a value and
        // useContext reads it without prop drilling.
        detectedPatterns.push({ category: 'dependencyInjection', name: 'React Context' });
      }
      if (summary.usesSuspense) {
        detectedPatterns.push({ category: 'reactivity', name: 'Suspense' });
      }
      if (summary.usesActionState) {
        detectedPatterns.push({ category: 'reactivity', name: 'Actions' });
      }
      if (summary.usesOptimistic) {
        detectedPatterns.push({ category: 'reactivity', name: 'Optimistic UI' });
      }
      if (summary.usesFormStatus) {
        detectedPatterns.push({ category: 'forms', name: 'Form status' });
      }
      if (summary.usesMemoization) {
        detectedPatterns.push({ category: 'reactivity', name: 'Memoization' });
      }
      if (summary.customHooks.length > 0) {
        detectedPatterns.push({ category: 'reactHooks', name: 'Custom hooks' });
      }
      if (summary.builtinHooksUsed.length > 0) {
        detectedPatterns.push({ category: 'reactHooks', name: 'Built-in hooks' });
      }

      for (const signal of REACT_LIBRARY_SIGNALS) {
        if (importSources.has(signal.source)) {
          detectedPatterns.push({ category: signal.category, name: signal.name });
        }
      }
    } catch (error) {
      console.warn(`Failed to parse React file ${filePath}:`, error);
    }

    const chunks = await createChunksFromCode(
      content,
      filePath,
      relativePath,
      language,
      components,
      {
        framework: 'react',
        detectedPatterns
      }
    );

    return {
      filePath,
      language,
      framework: 'react',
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
      if (packageInfo.allDependencies.react) indicators.push('dep:react');
      if (packageInfo.allDependencies['react-dom']) indicators.push('dep:react-dom');
      if (packageInfo.allDependencies['@types/react']) indicators.push('dep:@types/react');
      if (packageInfo.allDependencies['react-native']) indicators.push('dep:react-native');

      // Add disk-based indicators for plain JS React projects (CRA, Vite)
      try {
        await fs.stat(path.join(rootPath, 'src'));
        indicators.push('disk:src-directory');
      } catch {
        /* absent */
      }
      try {
        await fs.stat(path.join(rootPath, 'public', 'index.html'));
        indicators.push('disk:public-index-html');
      } catch {
        /* absent */
      }

      // Only claim React when the react package is an actual dependency.
      if (indicators.includes('dep:react')) {
        metadata.framework = {
          name: 'React',
          version: normalizeAnalyzerVersion(packageInfo.allDependencies.react),
          type: 'react',
          variant: 'unknown',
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
    } catch (error) {
      if (!isFileNotFoundError(error)) {
        console.warn('Failed to read React project metadata:', error);
      }
    }

    metadata.statistics = await loadAnalyzerIndexStatistics(rootPath);
    return metadata;
  }

  getSnippetPattern(category: string, name: string): RegExp | null {
    if (name !== 'React Context') return null;
    if (category === 'stateManagement') return /\bcreateContext\s*[<(]/;
    if (category === 'dependencyInjection') {
      // The last alternative is React 19's `<ThemeContext value={...}>`.
      return /\buseContext\s*[<(]|\.(?:Provider|Consumer)\b|<[A-Z]\w*Context\s[^>]*?\bvalue\s*=/;
    }
    return null;
  }

  summarize(chunk: CodeChunk): string {
    const componentName =
      typeof chunk.metadata.componentName === 'string' ? chunk.metadata.componentName : undefined;
    if (componentName && chunk.componentType) {
      return `${componentName} (${chunk.componentType}) in ${path.basename(chunk.filePath)}.`;
    }
    if (componentName) {
      return `${componentName} in ${path.basename(chunk.filePath)}.`;
    }
    return `React code in ${path.basename(chunk.filePath)}: lines ${chunk.startLine}-${chunk.endLine}.`;
  }
}

function summarizeReactProgram(
  program: TSESTree.Program,
  reactUseBindings: ReadonlySet<string>,
  contextBindings: ContextBindings
): ReactAstSummary {
  const components: CodeComponent[] = [];
  const builtinHooksUsed = new Set<string>();
  const customHooks = new Set<string>();
  const contextProviders: ContextProviderCandidate[] = [];
  let usesContext = false;
  let injectsContext = false;
  let usesMemoization = false;
  let usesSuspense = false;
  let usesActionState = false;
  let usesOptimistic = false;
  let usesFormStatus = false;

  walkAst(program, (node, parent) => {
    if (node.type === 'CallExpression') {
      const calleeName = getCalleeName(node.callee);
      const usesReactUse = calleeName !== null && reactUseBindings.has(calleeName);
      if (calleeName && (BUILTIN_HOOKS.has(calleeName) || usesReactUse)) {
        builtinHooksUsed.add(calleeName);
      }
      if (calleeName === 'createContext' || calleeName === 'useContext') {
        usesContext = true;
      }
      if (calleeName === 'useContext') {
        injectsContext = true;
      }
      if (calleeName === 'memo' || calleeName === 'useMemo' || calleeName === 'useCallback') {
        usesMemoization = true;
      }
      if (calleeName === 'lazy') {
        usesSuspense = true;
      }
      if (usesReactUse) {
        usesSuspense = true;
      }
      if (calleeName === 'useActionState') {
        usesActionState = true;
      }
      if (calleeName === 'useOptimistic') {
        usesOptimistic = true;
      }
      if (calleeName === 'useFormStatus') {
        usesFormStatus = true;
      }
      if (
        calleeName === 'createContext' &&
        parent?.type === 'VariableDeclarator' &&
        parent.id.type === 'Identifier'
      ) {
        usesContext = true;
      }
    }

    if (node.type === 'JSXElement') {
      const tagName = getJsxTagName(node.openingElement.name);
      if (tagName === 'Suspense' || tagName === 'React.Suspense') {
        usesSuspense = true;
      }
      if (tagName?.endsWith('.Provider')) {
        const contextName = tagName.slice(0, -'.Provider'.length);
        const firstDot = contextName.indexOf('.');
        const root = firstDot === -1 ? contextName : contextName.slice(0, firstDot);
        if (
          contextBindings.createdAny.has(contextName) ||
          contextBindings.imported.has(contextName) ||
          (firstDot !== -1 &&
            contextName.endsWith('Context') &&
            contextBindings.importedNamespaces.has(root))
        ) {
          contextProviders.push({ element: node, root });
        }
      } else if (tagName?.endsWith('.Consumer')) {
        usesContext = true;
        injectsContext = true;
      } else if (
        tagName &&
        contextBindings.directProviders.has(tagName) &&
        hasJsxValueProp(node.openingElement)
      ) {
        // React 19 renders a context directly as its own provider.
        contextProviders.push({ element: node, root: tagName });
      }
    }

    if (node.type === 'FunctionDeclaration' && node.id?.name) {
      const name = node.id.name;
      if (isCustomHookName(name)) {
        customHooks.add(name);
        components.push(toComponent(name, node, 'function', 'hook', { reactType: 'custom-hook' }));
      } else if (isComponentName(name) && containsJsx(node.body)) {
        components.push(
          toComponent(name, node, 'function', 'component', { reactType: 'function-component' })
        );
      }
    }

    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
      const variableName = node.id.name;
      if (
        node.init &&
        (node.init.type === 'ArrowFunctionExpression' || node.init.type === 'FunctionExpression')
      ) {
        if (isCustomHookName(variableName)) {
          customHooks.add(variableName);
          components.push(
            toComponent(variableName, node, 'function', 'hook', { reactType: 'custom-hook' })
          );
        } else if (isComponentName(variableName) && containsJsx(node.init.body)) {
          components.push(
            toComponent(variableName, node, 'function', 'component', {
              reactType: 'function-component'
            })
          );
        }
      }
    }

    if (node.type === 'ClassDeclaration' && node.id?.name && isReactComponentSuperclass(node)) {
      components.push(
        toComponent(node.id.name, node, 'class', 'component', { reactType: 'class-component' })
      );
    }
  });

  if (
    !injectsContext &&
    contextProviders.length > 0 &&
    hasUnshadowedContextProvider(program, contextProviders)
  ) {
    usesContext = true;
    injectsContext = true;
  }

  return {
    components: dedupeComponents(components),
    builtinHooksUsed: Array.from(builtinHooksUsed).sort(),
    customHooks: Array.from(customHooks).sort(),
    usesContext,
    injectsContext,
    usesMemoization,
    usesSuspense,
    usesActionState,
    usesOptimistic,
    usesFormStatus
  };
}

interface ContextProviderCandidate {
  element: TSESTree.JSXElement;
  root: string;
}

function hasUnshadowedContextProvider(
  program: TSESTree.Program,
  candidates: ContextProviderCandidate[]
): boolean {
  const parents = new Map<TSESTree.Node, TSESTree.Node>();
  const bindings = new Map<TSESTree.Node, Set<string>>();
  const addBinding = (scope: TSESTree.Node | undefined, pattern: TSESTree.Node | null) => {
    if (!scope || !pattern) return;
    let names = bindings.get(scope);
    if (!names) {
      names = new Set();
      bindings.set(scope, names);
    }
    addContextBindingNames(pattern, names);
  };

  // Collect declarations before resolving tags so a later declaration can shadow a root.
  walkAst(program, (node, parent) => {
    if (parent) parents.set(node, parent);
    switch (node.type) {
      case 'VariableDeclaration': {
        const scope = contextDeclarationScope(node, parents, node.kind === 'var');
        for (const { id } of node.declarations) addBinding(scope, id);
        break;
      }
      case 'FunctionDeclaration':
      case 'ClassDeclaration':
        addBinding(contextDeclarationScope(node, parents), node.id);
        break;
      case 'TSModuleDeclaration': {
        if (!namespaceHasValue(node)) break;
        let name: TSESTree.Node = node.id;
        while (name.type === 'TSQualifiedName') name = name.left;
        addBinding(contextDeclarationScope(node, parents) ?? program, name);
        break;
      }
      case 'ClassExpression':
        addBinding(node, node.id);
        break;
      case 'CatchClause':
        addBinding(node, node.param);
        break;
    }
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      for (const parameter of node.params) addBinding(node, parameter);
      if (node.type === 'FunctionExpression') addBinding(node, node.id);
    }
  });

  return candidates.some(({ element, root }) => {
    let child: TSESTree.Node = element;
    for (let scope = parents.get(child); scope; scope = parents.get(scope)) {
      if (
        bindings.get(scope)?.has(root) &&
        (scope.type !== 'SwitchStatement' || child.type === 'SwitchCase')
      ) {
        return false;
      }
      child = scope;
    }
    return true;
  });
}

function contextDeclarationScope(
  declaration: TSESTree.Node,
  parents: ReadonlyMap<TSESTree.Node, TSESTree.Node>,
  isVar = false
): TSESTree.Node | undefined {
  for (let scope = parents.get(declaration); scope; scope = parents.get(scope)) {
    if (scope.type === 'StaticBlock' || scope.type === 'TSModuleBlock') return scope;
    if (isVar) {
      if (
        scope.type === 'FunctionDeclaration' ||
        scope.type === 'FunctionExpression' ||
        scope.type === 'ArrowFunctionExpression'
      ) {
        // Function-body vars do not shadow JSX in that function's parameter defaults.
        return scope.body;
      }
    } else if (
      scope.type === 'BlockStatement' ||
      scope.type === 'ForStatement' ||
      scope.type === 'ForInStatement' ||
      scope.type === 'ForOfStatement' ||
      scope.type === 'SwitchStatement'
    ) {
      return scope;
    }
  }
  return undefined;
}

function addContextBindingNames(pattern: TSESTree.Node, names: Set<string>): void {
  switch (pattern.type) {
    case 'Identifier':
      names.add(pattern.name);
      break;
    case 'AssignmentPattern':
      addContextBindingNames(pattern.left, names);
      break;
    case 'RestElement':
      addContextBindingNames(pattern.argument, names);
      break;
    case 'ArrayPattern':
      for (const element of pattern.elements) {
        if (element) addContextBindingNames(element, names);
      }
      break;
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        addContextBindingNames(property.type === 'Property' ? property.value : property, names);
      }
      break;
    case 'TSParameterProperty':
      addContextBindingNames(pattern.parameter, names);
      break;
  }
}

function namespaceHasValue(node: TSESTree.Node): boolean {
  switch (node.type) {
    case 'TSModuleDeclaration':
      return (
        node.kind !== 'global' &&
        node.id.type !== 'Literal' &&
        (node.body?.body.some(namespaceHasValue) ?? false)
      );
    case 'ExportNamedDeclaration':
      return (
        node.exportKind !== 'type' &&
        (node.declaration
          ? namespaceHasValue(node.declaration)
          : node.specifiers.some((specifier) => specifier.exportKind !== 'type'))
      );
    case 'ExportAllDeclaration':
      return node.exportKind !== 'type';
    case 'ImportDeclaration':
    case 'TSImportEqualsDeclaration':
      return node.importKind !== 'type';
    case 'TSInterfaceDeclaration':
    case 'TSTypeAliasDeclaration':
    case 'EmptyStatement':
      return false;
    default:
      return true;
  }
}

/**
 * Names that hold a context in this file.
 * - `directProviders`: locally created React contexts and confirmed default context imports
 *   with a `Context` suffix that are rendered directly.
 * - `createdAny`: local names from React's factory or any factory spelled `createContext`
 *   (for example use-context-selector), which also returns a context with a Provider.
 * - `imported`: names recognized by their import or a default-exported context.
 * - `importedNamespaces`: non-React default and namespace imports that can expose
 *   `Context`-suffixed members.
 */
interface ContextBindings {
  directProviders: Set<string>;
  createdAny: Set<string>;
  imported: Set<string>;
  importedNamespaces: Set<string>;
}

function getContextFactory(program: TSESTree.Program) {
  const reactFactories = new Set<string>();
  const reactNamespaces = new Set<string>(['React']);
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || statement.source.value !== 'react') continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== 'ImportSpecifier') reactNamespaces.add(specifier.local.name);
      else if (getModuleExportedName(specifier.imported) === 'createContext') {
        reactFactories.add(specifier.local.name);
      }
    }
  }

  return (initializer: TSESTree.Node | null): 'react' | 'other' | null => {
    const node = unwrapContextExpression(initializer);
    if (node?.type !== 'CallExpression') return null;
    const callee = node.callee;
    if (callee.type === 'Identifier') {
      if (reactFactories.has(callee.name)) return 'react';
      return callee.name === 'createContext' ? 'other' : null;
    }
    if (
      callee.type === 'MemberExpression' &&
      callee.object.type === 'Identifier' &&
      callee.property.type === 'Identifier' &&
      callee.property.name === 'createContext'
    ) {
      return reactNamespaces.has(callee.object.name) ? 'react' : 'other';
    }
    return null;
  };
}

function hasJsxValueProp(node: TSESTree.JSXOpeningElement): boolean {
  return node.attributes.some(
    (attribute) =>
      attribute.type === 'JSXAttribute' &&
      attribute.name.type === 'JSXIdentifier' &&
      attribute.name.name === 'value'
  );
}

async function collectContextBindings(
  program: TSESTree.Program,
  filePath: string
): Promise<ContextBindings> {
  const directProviders = new Set<string>();
  const createdAny = new Set<string>();
  const imported = new Set<string>();
  const importedNamespaces = new Set<string>();
  const defaultImports = new Map<string, string>();
  const contextFactory = getContextFactory(program);

  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration') continue;
    const fromReact = statement.source.value === 'react';
    for (const specifier of statement.specifiers) {
      const localName = specifier.local.name;
      if (specifier.type === 'ImportSpecifier') {
        const importedName = getModuleExportedName(specifier.imported);
        if (localName.endsWith('Context') || importedName.endsWith('Context')) {
          imported.add(localName);
        }
      } else {
        if (!fromReact) importedNamespaces.add(localName);
        if (!fromReact && specifier.type === 'ImportDefaultSpecifier') {
          if (statement.importKind === 'type') continue;
          const source = statement.source.value;
          const relative = RELATIVE_MODULE_SPECIFIER.test(source);
          if (relative || !localName.endsWith('Context')) {
            defaultImports.set(localName, source);
            continue;
          }
        }
        if (localName.endsWith('Context')) imported.add(localName);
      }
    }
  }

  for (const declaration of topLevelVariables(program)) {
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== 'Identifier') continue;
      const factory = contextFactory(declarator.init);
      if (!factory) continue;
      createdAny.add(declarator.id.name);
      if (factory === 'react') directProviders.add(declarator.id.name);
    }
  }

  if (defaultImports.size > 0) {
    const providerNames = new Set<string>();
    const directNames = new Set<string>();
    walkAst(program, (node) => {
      if (node.type !== 'JSXOpeningElement') return;
      const tag = node.name;
      if (
        tag.type === 'JSXMemberExpression' &&
        tag.object.type === 'JSXIdentifier' &&
        tag.property.name === 'Provider'
      ) {
        providerNames.add(tag.object.name);
      } else if (
        tag.type === 'JSXIdentifier' &&
        tag.name.endsWith('Context') &&
        hasJsxValueProp(node)
      ) {
        directNames.add(tag.name);
      }
    });
    for (const [name, source] of defaultImports) {
      const provider = providerNames.has(name);
      const relative = RELATIVE_MODULE_SPECIFIER.test(source);
      const direct = relative && directNames.has(name);
      if (!provider && !direct) continue;
      const evidence = relative ? await inspectDefaultContext(filePath, source) : 'unknown';
      if (direct && evidence === 'context') directProviders.add(name);
      if (
        provider &&
        (evidence === 'context' ||
          (evidence !== 'non-context' && name.endsWith('Context')) ||
          (evidence === 'unknown' && /context(?:\.[^.]+)?$/i.test(path.posix.basename(source))))
      ) {
        imported.add(name);
      }
    }
  }

  return { directProviders, createdAny, imported, importedNamespaces };
}

function unwrapContextExpression(node: TSESTree.Node | null): TSESTree.Node | null {
  while (
    node?.type === 'TSAsExpression' ||
    node?.type === 'TSSatisfiesExpression' ||
    node?.type === 'TSNonNullExpression' ||
    node?.type === 'TSTypeAssertion'
  ) {
    node = node.expression;
  }
  return node;
}

function* topLevelVariables(program: TSESTree.Program): Iterable<TSESTree.VariableDeclaration> {
  for (const statement of program.body) {
    const declaration =
      statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type === 'VariableDeclaration') yield declaration;
  }
}

type DefaultContextEvidence = 'context' | 'non-context' | 'unknown' | 'missing';

function getDefaultContextExport(program: TSESTree.Program): DefaultContextEvidence {
  const contextFactory = getContextFactory(program);
  const isContextCall = (node: TSESTree.Node | null): boolean => {
    const value = unwrapContextExpression(node);
    return (
      value?.type === 'CallExpression' &&
      !(value.callee.type === 'MemberExpression' && value.callee.computed) &&
      contextFactory(value) !== null
    );
  };
  const defaultNames = new Set<string>();
  let plainDefault = false;
  for (const statement of program.body) {
    if (statement.type === 'ExportDefaultDeclaration') {
      const value = unwrapContextExpression(statement.declaration);
      if (isContextCall(value)) return 'context';
      if (value?.type === 'Identifier') defaultNames.add(value.name);
      plainDefault =
        value?.type === 'ObjectExpression' ||
        value?.type === 'FunctionDeclaration' ||
        value?.type === 'FunctionExpression' ||
        value?.type === 'ArrowFunctionExpression' ||
        value?.type === 'ClassDeclaration' ||
        value?.type === 'ClassExpression' ||
        (value?.type === 'Literal' && !('regex' in value)) ||
        (value?.type === 'TemplateLiteral' && value.expressions.length === 0);
    } else if (
      statement.type === 'ExportNamedDeclaration' &&
      statement.exportKind !== 'type' &&
      !statement.source
    ) {
      for (const specifier of statement.specifiers) {
        if (
          specifier.exportKind !== 'type' &&
          getModuleExportedName(specifier.exported) === 'default'
        ) {
          defaultNames.add(getModuleExportedName(specifier.local));
        }
      }
    }
  }
  if (defaultNames.size > 0) {
    for (const declaration of topLevelVariables(program)) {
      if (
        declaration.kind === 'const' &&
        declaration.declarations.some(
          ({ id, init }) =>
            id.type === 'Identifier' && defaultNames.has(id.name) && isContextCall(init)
        )
      ) {
        return 'context';
      }
    }
  }
  if (!plainDefault) return 'unknown';

  // A factory reference anywhere in the module makes a plain-looking default inconclusive.
  let couldCreateContext = false;
  walkAst(program, (node) => {
    if (
      (node.type === 'Identifier' && node.name === 'createContext') ||
      (node.type === 'Literal' && node.value === 'createContext')
    ) {
      couldCreateContext = true;
    }
  });
  return couldCreateContext ? 'unknown' : 'non-context';
}

const RELATIVE_MODULE_SPECIFIER = /^\.\.?(?:\/|$)/;
const CONTEXT_MODULE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mts', '.cts', '.mjs', '.cjs'];
const TYPESCRIPT_COUNTERPARTS: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts']
};

async function inspectDefaultContext(
  filePath: string,
  source: string
): Promise<DefaultContextEvidence> {
  const base = path.resolve(path.dirname(filePath), source);
  const extension = path.extname(base);
  const candidates = [
    base,
    ...(TYPESCRIPT_COUNTERPARTS[extension] ?? []).map(
      (ext) => base.slice(0, -extension.length) + ext
    ),
    ...CONTEXT_MODULE_EXTENSIONS.map((ext) => base + ext),
    ...CONTEXT_MODULE_EXTENSIONS.map((ext) => path.join(base, 'index' + ext))
  ];
  for (const candidate of candidates) {
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
    } catch (error) {
      if (isFileNotFoundError(error)) continue;
      return 'unknown';
    }
    try {
      return getDefaultContextExport(
        parse(await fs.readFile(candidate, 'utf8'), {
          filePath: candidate,
          jsx: true,
          sourceType: 'module'
        })
      );
    } catch {
      return 'unknown';
    }
  }
  return 'missing';
}

function addReactUseBindings(bindings: Set<string>, specifiers: TSESTree.ImportClause[]): void {
  for (const specifier of specifiers) {
    if (
      specifier.type === 'ImportSpecifier' &&
      getModuleExportedName(specifier.imported) === 'use'
    ) {
      bindings.add(specifier.local.name);
    }
    if (
      specifier.type === 'ImportDefaultSpecifier' ||
      specifier.type === 'ImportNamespaceSpecifier'
    ) {
      bindings.add(`${specifier.local.name}.use`);
    }
  }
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
      if (specifier.exported.type === 'Identifier') {
        exports.push({ name: specifier.exported.name, isDefault: false, type: 're-export' });
      }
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
  return getModuleExportedName(specifier.imported);
}

function getPackageName(importSource: string): string {
  if (importSource.startsWith('@')) {
    const [scope, name] = importSource.split('/');
    return name ? `${scope}/${name}` : importSource;
  }
  return importSource.split('/')[0] || importSource;
}

function detectDependencyList(
  allDependencies: Record<string, string>,
  candidates: ReadonlyArray<readonly [string, string]>
): string[] {
  return candidates
    .filter(([dependencyName]) => Boolean(allDependencies[dependencyName]))
    .map(([, label]) => label);
}

function isComponentName(name: string): boolean {
  return /^[A-Z]/.test(name);
}

function isCustomHookName(name: string): boolean {
  return /^use[A-Z0-9]/.test(name);
}

function isReactComponentSuperclass(node: TSESTree.ClassDeclaration): boolean {
  const superClass = node.superClass;
  if (!superClass) {
    return false;
  }
  if (superClass.type === 'Identifier') {
    return superClass.name === 'Component' || superClass.name === 'PureComponent';
  }
  if (
    superClass.type === 'MemberExpression' &&
    superClass.object.type === 'Identifier' &&
    superClass.property.type === 'Identifier'
  ) {
    return (
      superClass.object.name === 'React' &&
      (superClass.property.name === 'Component' || superClass.property.name === 'PureComponent')
    );
  }
  return false;
}

function containsJsx(node: TSESTree.Node | TSESTree.Node[] | null): boolean {
  if (!node) {
    return false;
  }

  let found = false;
  walkAst(node, (candidate) => {
    if (candidate.type === 'JSXElement' || candidate.type === 'JSXFragment') {
      found = true;
    }
  });
  return found;
}

function getCalleeName(node: TSESTree.Expression | TSESTree.Super): string | null {
  if (node.type === 'Identifier') {
    return node.name;
  }
  if (node.type === 'Super') {
    return null;
  }
  if (
    node.type === 'MemberExpression' &&
    node.object.type === 'Identifier' &&
    node.property.type === 'Identifier'
  ) {
    return node.property.name;
  }
  return null;
}

function getJsxTagName(
  node: TSESTree.JSXTagNameExpression | TSESTree.JSXIdentifier
): string | null {
  if (node.type === 'JSXIdentifier') {
    return node.name;
  }
  if (node.type === 'JSXMemberExpression') {
    const objectName = getJsxTagName(node.object);
    const propertyName = getJsxTagName(node.property);
    return objectName && propertyName ? `${objectName}.${propertyName}` : null;
  }
  return null;
}

function getModuleExportedName(node: TSESTree.Identifier | TSESTree.StringLiteral): string {
  return node.type === 'Identifier' ? node.name : String(node.value);
}

function toComponent(
  name: string,
  node: TSESTree.FunctionDeclaration | TSESTree.VariableDeclarator | TSESTree.ClassDeclaration,
  type: string,
  componentType: string,
  metadata: Record<string, unknown>
): CodeComponent {
  return {
    name,
    type,
    componentType,
    startLine: node.loc?.start.line ?? 1,
    endLine: node.loc?.end.line ?? node.loc?.start.line ?? 1,
    metadata
  };
}

function dedupeComponents(components: CodeComponent[]): CodeComponent[] {
  const seen = new Set<string>();
  return components.filter((component) => {
    const key = `${component.name}:${component.startLine}:${component.endLine}:${component.componentType}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function walkAst(
  root: TSESTree.Node | TSESTree.Node[],
  visit: (node: TSESTree.Node, parent: TSESTree.Node | null) => void
): void {
  const pending: Array<{ node: TSESTree.Node; parent: TSESTree.Node | null }> = [];
  if (Array.isArray(root)) {
    for (const node of root) {
      pending.push({ node, parent: null });
    }
  } else {
    pending.push({ node: root, parent: null });
  }

  const visited = new Set<TSESTree.Node>();
  while (pending.length > 0) {
    const next = pending.pop();
    if (!next || visited.has(next.node)) {
      continue;
    }
    visited.add(next.node);
    visit(next.node, next.parent);

    for (const child of getChildNodes(next.node)) {
      pending.push({ node: child, parent: next.node });
    }
  }
}

function getChildNodes(node: TSESTree.Node): TSESTree.Node[] {
  const children: TSESTree.Node[] = [];
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) {
          children.push(item);
        }
      }
    } else if (isNode(value)) {
      children.push(value);
    }
  }
  return children;
}

function isNode(value: unknown): value is TSESTree.Node {
  return value !== null && typeof value === 'object' && 'type' in value;
}
