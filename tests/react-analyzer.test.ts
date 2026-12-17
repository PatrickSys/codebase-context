import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { ReactAnalyzer } from '../src/analyzers/react/index';
import { analyzerRegistry } from '../src/core/analyzer-registry.js';
import { CodebaseIndexer } from '../src/core/indexer.js';
import { resolveProjectPaths } from '../src/project-state.js';
import { handle as searchCodebase } from '../src/tools/search-codebase.js';

const REACT_CONTEXT_DI = { category: 'dependencyInjection', name: 'React Context' };

describe('ReactAnalyzer', () => {
  it.each([
    [
      'local namespace',
      'Local',
      'namespace C { export namespace AuthContext { export function Provider() { return <div />; } } }',
      false
    ],
    [
      'exported namespace',
      'Feature',
      'export namespace C { export namespace AuthContext { export function Provider() { return <div />; } } }',
      false
    ],
    [
      'type-only namespace',
      'Feature',
      'export namespace C { export namespace Types { export interface Props {} export type Id = string; } }',
      true
    ]
  ])('resolves namespace shadowing for a %s', async (_label, outer, declaration, expected) => {
    const code = `
import * as C from './contexts';
export namespace ${outer} {
  ${declaration}
  export function App() { return <C.AuthContext.Provider value={1}><div /></C.AuthContext.Provider>; }
}`;
    const result = await new ReactAnalyzer().analyze('feature.tsx', code);
    const patterns = result.metadata.detectedPatterns ?? [];
    (expected ? expect(patterns) : expect(patterns).not).toContainEqual(REACT_CONTEXT_DI);
  });

  it.each([
    ['context basename', './AuthContext', null, null, true],
    ['hyphenated basename', './auth-context', null, null, true],
    ['dotted basename', './auth.context', null, null, true],
    ['underscored basename with extension', './auth_context.tsx', null, null, true],
    ['direct default export', './auth', 'auth.ts', 'export default createContext(0);', true],
    [
      'direct default export from a renamed React factory',
      './auth',
      'auth.ts',
      "import { createContext as makeContext } from 'react'; export default makeContext(0);",
      true
    ],
    [
      'default-exported constant from a renamed React factory',
      './auth',
      'auth.ts',
      "import { createContext as makeContext } from 'react'; const Auth = makeContext(0); export default Auth;",
      true
    ],
    [
      'default export from an aliased React namespace',
      './auth',
      'auth.ts',
      "import * as R from 'react'; export default R.createContext(0);",
      true
    ],
    [
      'default export from a renamed non-React factory',
      './auth',
      'auth.ts',
      "import { createContext as makeContext } from 'other-lib'; export default makeContext(0);",
      false
    ],
    [
      'default export of a wrapped context',
      './auth',
      'auth.ts',
      'const Auth = createContext(0) as Context<number>; export default Auth;',
      true
    ],
    [
      'aliased default export in a directory',
      './auth',
      'auth/index.ts',
      'const Auth = React.createContext(0)!; export { Auth as default };',
      true
    ],
    [
      'JavaScript specifier for a TypeScript module',
      './auth.js',
      'auth.ts',
      'export default (createContext(0) satisfies Context<number>);',
      true
    ],
    ['plain object export', './auth', 'auth.ts', 'export default { Provider: () => null };', false],
    ['missing module', './auth', null, null, false]
  ])(
    'detects a default-imported context for a %s',
    async (_label, specifier, moduleFile, moduleCode, expected) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'react-context-'));
      try {
        if (moduleFile && moduleCode) {
          const modulePath = path.join(dir, moduleFile);
          await mkdir(path.dirname(modulePath), { recursive: true });
          await writeFile(modulePath, moduleCode);
        }
        const code = `import Auth from '${specifier}';
export function App() { return <Auth.Provider value={1}><div /></Auth.Provider>; }`;
        const result = await new ReactAnalyzer().analyze(path.join(dir, 'feature.tsx'), code);
        const patterns = result.metadata.detectedPatterns ?? [];
        (expected ? expect(patterns) : expect(patterns).not).toContainEqual(REACT_CONTEXT_DI);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  it.each([
    [
      'namespace import shadowed by a local variable',
      "import * as C from './contexts'; export function App() { const C = { AuthContext: { Provider: () => <div /> } }; return <C.AuthContext.Provider value={1}><div /></C.AuthContext.Provider>; }",
      false
    ],
    [
      'context-named default import',
      "import AuthContext from './AuthContext'; export function App() { return <AuthContext.Provider value={1}><div /></AuthContext.Provider>; }",
      true
    ],
    [
      'aliased named context import',
      "import { AuthContext as Auth } from './contexts'; export function App() { return <Auth.Provider value={1}><div /></Auth.Provider>; }",
      true
    ],
    [
      'shadowed named import in a nested function',
      "import { AuthContext as Auth } from './contexts'; export function App() { function Nested() { const Auth = { Provider: () => <div /> }; return <Auth.Provider />; } return <Nested />; }",
      false
    ],
    [
      'named import outside a nested shadow',
      "import { AuthContext as Auth } from './contexts'; export function App() { function Nested() { const Auth = { Provider: () => <div /> }; return <Auth.Provider />; } return <Auth.Provider value={1}><Nested /></Auth.Provider>; }",
      true
    ],
    [
      'parameter shadow',
      "import { AuthContext as Auth } from './contexts'; export function App(Auth: (p: { value: number }) => JSX.Element) { return <Auth value={1} />; }",
      false
    ],
    [
      'local context rendered directly',
      "import { createContext } from 'react'; const Auth = createContext(0); export function App() { return <Auth value={1} />; }",
      true
    ],
    [
      'local context shadowed by a component',
      "import { createContext } from 'react'; const Auth = createContext(0); export function App() { const Auth = (_p: { value: number }) => <div />; return <Auth value={1} />; }",
      false
    ],
    [
      'context-named import of a generic path',
      "import AuthContext from './auth'; export function App() { return <AuthContext.Provider value={1}><div /></AuthContext.Provider>; }",
      true
    ],
    [
      'local default-exported context',
      "import { createContext } from 'react'; const Auth = createContext(0) as React.Context<number>; export default Auth; export function App() { return <Auth.Provider value={1}><div /></Auth.Provider>; }",
      true
    ],
    [
      'shadowed namespace with a self-closing provider',
      "import * as C from './contexts'; export function App() { const C = { AuthContext: { Provider: () => <div /> } }; return <C.AuthContext.Provider />; }",
      false
    ],
    [
      'standalone default-exported context',
      "import { createContext } from 'react'; export default createContext(0);",
      false,
      true
    ]
  ])(
    'preserves React context detection for a %s',
    async (_label, code, expected, stateManagement) => {
      const result = await new ReactAnalyzer().analyze('feature.tsx', code);
      const patterns = result.metadata.detectedPatterns ?? [];
      (expected ? expect(patterns) : expect(patterns).not).toContainEqual(REACT_CONTEXT_DI);
      if (stateManagement) {
        expect(patterns).toContainEqual({ category: 'stateManagement', name: 'React Context' });
      }
    }
  );

  it.each([
    [
      'src/page.js',
      `export function renderWelcome(name) {
  return "<strong>" + name + "</strong>";
}
`
    ],
    [
      'src/control.ts',
      `// example: import { useState } from "react"
export function plainControl(value: number) { return value + 1; }
`
    ],
    ['src/example.mjs', 'const sample = `require("react")`;'],
    ['src/example.cts', '/* React.createElement("div") */ export const value = 2;']
  ])('ignores React lookalikes in strings and comments in %s', (file, code) => {
    expect(new ReactAnalyzer().canAnalyze(file, code)).toBe(false);
  });

  it('keeps useCounter in React-filtered search for a TypeScript require import', async () => {
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'cbc-react-import-'));
    try {
      analyzerRegistry.register(new ReactAnalyzer());
      await writeFile(
        path.join(rootPath, 'package.json'),
        JSON.stringify({ dependencies: { react: '^19.0.0' } })
      );
      await mkdir(path.join(rootPath, 'src'));
      await writeFile(
        path.join(rootPath, 'src', 'useCounter.ts'),
        'import React = require("react"); export function useCounter() { return React.useState(0); }'
      );
      await new CodebaseIndexer({ rootPath, config: { skipEmbedding: true } }).index();
      const response = await searchCodebase(
        { query: 'useCounter', filters: { framework: 'react' } },
        {
          rootPath,
          paths: await resolveProjectPaths(rootPath),
          indexState: { status: 'ready' },
          performIndexing: () => undefined
        }
      );
      expect(JSON.parse(response.content![0].text).results).toMatchObject([
        { file: `${path.join(rootPath, 'src', 'useCounter.ts')}:1-1` }
      ]);
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'card.js',
      'renderCard',
      "export async function renderCard() { const React = await import('react'); return React.createElement('div'); }"
    ],
    [
      'useCounter.mjs',
      'useCounter',
      'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const React = require("react"); export function useCounter() { return React.useState(0); }'
    ],
    [
      'useCounter.cjs',
      'useCounter',
      'const React = module.require("react"); exports.useCounter = function useCounter() { return React.useState(0); };'
    ],
    [
      'card.js',
      'renderCard',
      "import { React } from './vendor.js'; export function renderCard() { return React.createElement('div'); }",
      "export * as React from 'react';"
    ],
    [
      'card.js',
      'renderCard',
      "import * as React from './vendor.js'; export function renderCard() { return React.createElement('div'); }",
      "export { createElement } from 'react';"
    ],
    [
      'card.cjs',
      'renderCard',
      "const React = require('./vendor.cjs'); exports.renderCard = function renderCard() { return React.createElement('div'); };",
      "module.exports = require('react');"
    ]
  ])('keeps %s in React-filtered search', async (file, query, source, vendor?: string) => {
    const rootPath = await mkdtemp(path.join(os.tmpdir(), 'cbc-react-loader-'));
    try {
      const analyzer = new ReactAnalyzer();
      const filePath = path.join(rootPath, 'src', file);
      analyzerRegistry.register(analyzer);
      await writeFile(
        path.join(rootPath, 'package.json'),
        JSON.stringify({ dependencies: { react: '^19.0.0' } })
      );
      await mkdir(path.dirname(filePath));
      if (vendor)
        await writeFile(
          path.join(path.dirname(filePath), file.endsWith('.cjs') ? 'vendor.cjs' : 'vendor.js'),
          vendor
        );
      await writeFile(filePath, source);
      expect.soft(analyzer.canAnalyze(filePath, source)).toBe(true);
      await new CodebaseIndexer({ rootPath, config: { skipEmbedding: true } }).index();
      const response = await searchCodebase(
        { query, filters: { framework: 'react' } },
        {
          rootPath,
          paths: await resolveProjectPaths(rootPath),
          indexState: { status: 'ready' },
          performIndexing: () => undefined
        }
      );
      expect(JSON.parse(response.content![0].text).results).toMatchObject([
        { file: `${filePath}:1-1` }
      ]);
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it('resolves relative React imports by export origin', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cbc-react-barrel-'));
    try {
      const analyzer = new ReactAnalyzer();
      const file = path.join(root, 'card.js');
      const source =
        "import { UI } from './vendor.js'; export const card = UI.createElement('div');";
      const barrel = path.join(root, 'vendor.js');
      await writeFile(barrel, "export * as UI from 'react';");
      expect.soft(analyzer.canAnalyze(file, source)).toBe(true);
      await writeFile(barrel, 'export const UI = { createElement: (tag) => tag };');
      expect(analyzer.canAnalyze(file, source)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'a named namespace re-exported through a nested module',
      "import { React } from './vendor.js'; export const card = React.createElement('div');",
      {
        'vendor.js': "export * as React from './runtime.js';",
        'runtime.js': "export * from 'react';"
      },
      true
    ],
    [
      'a nested namespace that exposes createElement',
      "import { UI } from './vendor.js'; export const card = UI.createElement('div');",
      {
        'vendor.js': "export * as UI from './react-core.js';",
        'react-core.js': "export * from 'react';"
      },
      true
    ],
    [
      'a namespace import using useContext',
      "import * as hooks from './hooks.js'; export const theme = (Theme) => hooks.useContext(Theme);",
      { 'hooks.js': "export { useContext } from 'react';" },
      true
    ],
    [
      'a required namespace using useContext',
      "const hooks = require('./hooks.js'); exports.theme = (Theme) => hooks.useContext(Theme);",
      { 'hooks.js': "module.exports = require('react');" },
      true
    ],
    [
      'a namespace import from a non-React module',
      "import * as hooks from './hooks.js'; export const theme = (Theme) => hooks.useContext(Theme);",
      { 'hooks.js': "export { useContext } from 'other-lib';" },
      false
    ],
    [
      'a destructured namespace import',
      "import * as R from './vendor.js'; const { createElement } = R; export const card = createElement('div');",
      { 'vendor.js': "export { createElement } from 'react';" },
      true
    ]
  ])('recognizes React imports through %s', async (_label, source, modules, expected) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cbc-react-namespace-'));
    try {
      const analyzer = new ReactAnalyzer();
      for (const [name, code] of Object.entries(modules)) {
        await writeFile(path.join(root, name), code);
      }
      expect(analyzer.canAnalyze(path.join(root, 'card.js'), source)).toBe(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['import R = require("react"); export { R };', true],
    ['export import R = require("react");', true],
    ['export { useState as state } from "react";', true],
    ['export * from "react";', true],
    ['import React = require("other"); React.createElement("div");', false],
    ['function load(require) { return require("react"); }', false],
    ['function load(module) { return module.require("react"); }', false],
    ['const React = module["require"]("react");', true],
    [
      'import { createRequire as makeLoader } from "module"; function load() { const loadModule = makeLoader(import.meta.url); return loadModule("react"); }',
      true
    ],
    [
      'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); function load(require) { return require("react"); }',
      false
    ],
    [
      'import { createRequire } from "node:module"; const { load } = createRequire(import.meta.url); load("react");',
      false
    ],
    [
      'import { createRequire } from "node:module"; function load(createRequire) { const require = createRequire(import.meta.url); return require("react"); }',
      false
    ],
    [
      'import { createRequire } from "./module"; const require = createRequire(import.meta.url); require("react");',
      false
    ],
    ['function render(React) { return React.createElement("div"); }', false]
  ])('checks the module and local bindings for %s', (source, expected) => {
    expect(new ReactAnalyzer().canAnalyze('src/module.cts', source)).toBe(expected);
  });

  it('recognizes and parses real JSX in JavaScript without a React import', async () => {
    const analyzer = new ReactAnalyzer();
    const code = 'export function Card() { return <article>Title</article>; }';
    expect(analyzer.canAnalyze('src/card.js', code)).toBe(true);
    const result = await analyzer.analyze('src/card.js', code);
    expect(result.components.map(({ name }) => name)).toEqual(['Card']);
  });

  it('canAnalyze uses heuristics for non-JSX extensions', () => {
    const analyzer = new ReactAnalyzer();

    expect(analyzer.canAnalyze('/tmp/file.ts')).toBe(false);
    expect(analyzer.canAnalyze('/tmp/file.ts', 'import React from "react";')).toBe(true);
    expect(analyzer.canAnalyze('/tmp/file.js', 'const React = require("react");')).toBe(true);
    expect(analyzer.canAnalyze('/tmp/file.js', 'React.createElement("div");')).toBe(true);
  });

  it.each(['.ts', '.mts', '.cts'])(
    'does not claim %s files for TypeScript generic or angle-assertion syntax alone',
    (extension) => {
      const analyzer = new ReactAnalyzer();

      expect(
        analyzer.canAnalyze(
          `/tmp/file${extension}`,
          'const map = new Map<string, ProjectConfiguration>();'
        )
      ).toBe(false);
      expect(
        analyzer.canAnalyze(`/tmp/file${extension}`, 'const value = <ProjectConfiguration>input;')
      ).toBe(false);
    }
  );

  it.each(['.ts', '.mts', '.cts'])(
    'continues to recognize explicit React markers in %s files',
    (extension) => {
      const analyzer = new ReactAnalyzer();

      expect(
        analyzer.canAnalyze(`/tmp/file${extension}`, 'import { useState } from "react";')
      ).toBe(true);
      expect(analyzer.canAnalyze(`/tmp/file${extension}`, 'const React = require("react");')).toBe(
        true
      );
      expect(analyzer.canAnalyze(`/tmp/file${extension}`, 'React.createElement("div");')).toBe(
        true
      );
    }
  );

  it('continues to claim JSX extensions and JavaScript JSX syntax', () => {
    const analyzer = new ReactAnalyzer();

    expect(analyzer.canAnalyze('/tmp/file.tsx')).toBe(true);
    expect(analyzer.canAnalyze('/tmp/file.jsx')).toBe(true);
    expect(analyzer.canAnalyze('/tmp/file.js', 'const element = <section />;')).toBe(true);
  });

  it('detects components, hooks, context, and ecosystem signals', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'components', 'MyWidget.tsx');

    const code = `
import React, { Component, Suspense, createContext, useContext, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { useQuery } from "@tanstack/react-query";
import { configureStore } from "@reduxjs/toolkit";
import "tailwindcss";

export const ThemeContext = createContext("light");

export function useTheme() {
  const [count] = useState(0);
  return useContext(ThemeContext) + count;
}

export const MyWidget = () => {
  const theme = useTheme();
  const value = useMemo(() => theme, [theme]);
  useForm();
  z.string();
  useQuery({ queryKey: ["k"], queryFn: async () => 1 });
  configureStore({ reducer: {} });
  return <Suspense fallback={null}><div>{value}</div></Suspense>;
};

export class LegacyWidget extends Component {
  render() {
    return <div />;
  }
}
`;

    const result = await analyzer.analyze(filePath, code);

    expect(result.framework).toBe('react');
    expect(
      result.components.some(
        (component) => component.componentType === 'hook' && component.name === 'useTheme'
      )
    ).toBe(true);
    expect(
      result.components.some(
        (component) => component.componentType === 'component' && component.name === 'MyWidget'
      )
    ).toBe(true);
    expect(
      result.components.some(
        (component) => component.componentType === 'component' && component.name === 'LegacyWidget'
      )
    ).toBe(true);

    const patterns = (result.metadata.detectedPatterns || []) as Array<{
      category: string;
      name: string;
    }>;
    expect(patterns).toContainEqual({ category: 'stateManagement', name: 'React Context' });
    expect(patterns).toContainEqual({ category: 'reactivity', name: 'Suspense' });
    expect(patterns).toContainEqual({ category: 'reactivity', name: 'Memoization' });
    expect(patterns).toContainEqual({ category: 'reactHooks', name: 'Custom hooks' });
    expect(patterns).toContainEqual({ category: 'reactHooks', name: 'Built-in hooks' });
    expect(patterns).toContainEqual({ category: 'forms', name: 'react-hook-form' });
    expect(patterns).toContainEqual({ category: 'validation', name: 'zod' });
    expect(patterns).toContainEqual({ category: 'data', name: 'tanstack-query' });
    expect(patterns).toContainEqual({ category: 'stateManagement', name: 'redux-toolkit' });
    expect(patterns).toContainEqual({ category: 'styling', name: 'tailwind' });
  });

  it('reports context providers and consumers as dependency injection', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'components', 'Shell.tsx');
    const code = `
import React, { createContext, useContext } from "react";

const ApiContext = createContext<Api | null>(null);
export const useApi = () => useContext(ApiContext);

export function Shell({ api }: { api: Api }) {
  return <ApiContext.Provider value={api}><Child /></ApiContext.Provider>;
}
`;

    const result = await analyzer.analyze(filePath, code);
    const patterns = (result.metadata.detectedPatterns || []) as Array<{
      category: string;
      name: string;
    }>;

    expect(patterns).toContainEqual({ category: 'stateManagement', name: 'React Context' });
    expect(patterns).toContainEqual({ category: 'dependencyInjection', name: 'React Context' });
    const snippet = analyzer.getSnippetPattern('dependencyInjection', 'React Context');
    expect(code.match(snippet!)?.[0]).toBe('useContext(');
  });

  it('gives a consumer-only file its own injection snippet', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'components', 'ApiBadge.tsx');
    const code = `
import { ApiContext } from "./api-context";

export function ApiBadge() {
  return <ApiContext.Consumer>{(api) => <span>{api.name}</span>}</ApiContext.Consumer>;
}
`;

    const result = await analyzer.analyze(filePath, code);
    const patterns = (result.metadata.detectedPatterns || []) as Array<{
      category: string;
      name: string;
    }>;

    expect(patterns).toContainEqual({ category: 'dependencyInjection', name: 'React Context' });
    const snippet = analyzer.getSnippetPattern('dependencyInjection', 'React Context');
    expect(code.match(snippet!)?.[0]).toBe('.Consumer');
  });

  it('does not treat creating a context alone as injection', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'state', 'theme.ts');
    const code = `
import { createContext } from "react";
export const ThemeContext = createContext("light");
`;

    const result = await analyzer.analyze(filePath, code);
    const patterns = (result.metadata.detectedPatterns || []) as Array<{
      category: string;
      name: string;
    }>;

    expect(patterns).toContainEqual({ category: 'stateManagement', name: 'React Context' });
    expect(patterns).not.toContainEqual({ category: 'dependencyInjection', name: 'React Context' });
  });

  it('does not treat a component member named Provider as context injection', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'components', 'LayoutShell.tsx');
    const code = `
import { Layout } from "./layout";

export function LayoutShell() {
  return <Layout.Provider value={1}><Child /></Layout.Provider>;
}
`;

    const result = await analyzer.analyze(filePath, code);
    const patterns = (result.metadata.detectedPatterns || []) as Array<{
      category: string;
      name: string;
    }>;

    expect(patterns).not.toContainEqual({
      category: 'dependencyInjection',
      name: 'React Context'
    });
    expect(patterns).not.toContainEqual({ category: 'stateManagement', name: 'React Context' });
  });

  it('counts a provider only when the tag is bound to a context', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'components', 'ThemeProvider.tsx');
    const localContext = `
import { createContext } from "react";

const ThemeContext = createContext("light");

export function ThemeProvider() {
  return <ThemeContext.Provider value="dark"><Child /></ThemeContext.Provider>;
}
`;
    const importedContext = `
import { AuthContext } from "./auth-context";

export function AuthGate() {
  return <AuthContext.Provider value={null}><Child /></AuthContext.Provider>;
}
`;

    for (const code of [localContext, importedContext]) {
      const result = await analyzer.analyze(filePath, code);
      const patterns = (result.metadata.detectedPatterns || []) as Array<{
        category: string;
        name: string;
      }>;

      expect(patterns).toContainEqual({ category: 'stateManagement', name: 'React Context' });
      expect(patterns).toContainEqual({ category: 'dependencyInjection', name: 'React Context' });
    }
  });

  it.each(['* as C', 'C'])('detects context providers through import %s', async (binding) => {
    const analyzer = new ReactAnalyzer();
    const code = `
import ${binding} from './contexts';
export function App() { return <C.AuthContext.Provider value={1}><div /></C.AuthContext.Provider>; }
`;

    const result = await analyzer.analyze('feature.tsx', code);
    expect(result.metadata.detectedPatterns).toContainEqual({
      category: 'dependencyInjection',
      name: 'React Context'
    });
  });

  it('ignores a Provider tag whose root is a local shadow of the import', async () => {
    const analyzer = new ReactAnalyzer();
    const code = `
import * as C from './contexts';
export function App() {
  const C = { AuthContext: { Provider: () => <div /> } };
  return <C.AuthContext.Provider value={1}><div /></C.AuthContext.Provider>;
}
`;

    const result = await analyzer.analyze('feature.tsx', code);
    const patterns = result.metadata.detectedPatterns ?? [];
    expect
      .soft(patterns)
      .not.toContainEqual({ category: 'stateManagement', name: 'React Context' });
    expect
      .soft(patterns)
      .not.toContainEqual({ category: 'dependencyInjection', name: 'React Context' });
  });

  it.each([' as Context<number>', ' satisfies Context<number>', '!'])(
    'detects providers from createContext expressions wrapped with %s',
    async (wrapper) => {
      const analyzer = new ReactAnalyzer();
      const code = `
import { createContext, type Context } from 'react';
const Auth = createContext(0)${wrapper};
export function App() { return <Auth.Provider value={1}><div /></Auth.Provider>; }
`;

      const result = await analyzer.analyze('feature.tsx', code);
      expect(result.metadata.detectedPatterns).toContainEqual({
        category: 'dependencyInjection',
        name: 'React Context'
      });
    }
  );

  it('detects React 19 direct context rendering as injection', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'components', 'ThemeSwitcher.tsx');
    const code = `
import { createContext, useState } from "react";

const ThemeContext = createContext("light");

export function ThemeSwitcher() {
  const [theme] = useState("dark");
  return <ThemeContext value={theme}><Child /></ThemeContext>;
}
`;

    const result = await analyzer.analyze(filePath, code);
    const patterns = (result.metadata.detectedPatterns || []) as Array<{
      category: string;
      name: string;
    }>;

    expect(patterns).toContainEqual({ category: 'stateManagement', name: 'React Context' });
    expect(patterns).toContainEqual({ category: 'dependencyInjection', name: 'React Context' });
    const snippet = analyzer.getSnippetPattern('dependencyInjection', 'React Context');
    expect(code.match(snippet!)?.[0]).toBe('<ThemeContext value=');
  });

  it('resolves React context factories through their imports', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'components', 'ThemeRoot.tsx');
    const injects = async (code: string): Promise<boolean> => {
      const result = await analyzer.analyze(filePath, code);
      const patterns = (result.metadata.detectedPatterns || []) as Array<{
        category: string;
        name: string;
      }>;
      return patterns.some(
        (pattern) => pattern.category === 'dependencyInjection' && pattern.name === 'React Context'
      );
    };
    const render = (factoryImport: string, factoryCall: string, element: string): string => `
${factoryImport}

const ThemeContext = ${factoryCall}(null);

export function ThemeRoot() {
  return ${element};
}
`;
    const provider = '<ThemeContext.Provider value="dark"><Child /></ThemeContext.Provider>';
    const direct = '<ThemeContext value="dark"><Child /></ThemeContext>';

    const aliased = 'import { createContext as makeContext } from "react";';
    expect(await injects(render(aliased, 'makeContext', provider))).toBe(true);
    expect(await injects(render(aliased, 'makeContext', direct))).toBe(true);

    const namespace = 'import * as R from "react";';
    expect(await injects(render(namespace, 'R.createContext', direct))).toBe(true);

    // Another library's factory still returns a context with a Provider, but a
    // context rendered directly is a React 19 feature of React's own factory.
    const selector = 'import { createContext } from "use-context-selector";';
    expect(await injects(render(selector, 'createContext', provider))).toBe(true);
    expect(await injects(render(selector, 'createContext', direct))).toBe(false);
  });

  it('detects React 19 action and optimistic hooks', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'components', 'CheckoutForm.tsx');

    const code = `
import { use, useActionState, useOptimistic } from "react";
import { useFormStatus } from "react-dom";

export function CheckoutForm({ cartPromise }: { cartPromise: Promise<string[]> }) {
  const cart = use(cartPromise);
  const [state, submitAction] = useActionState(async () => ({ ok: true }), { ok: false });
  const [optimisticCart] = useOptimistic(cart);
  const status = useFormStatus();

  return <form action={submitAction}>{state.ok && optimisticCart.length && status.pending}</form>;
}
`;

    const result = await analyzer.analyze(filePath, code);
    const patterns = (result.metadata.detectedPatterns || []) as Array<{
      category: string;
      name: string;
    }>;

    expect(patterns).toContainEqual({ category: 'reactHooks', name: 'Built-in hooks' });
    expect(patterns).toContainEqual({ category: 'reactivity', name: 'Actions' });
    expect(patterns).toContainEqual({ category: 'reactivity', name: 'Optimistic UI' });
    expect(patterns).toContainEqual({ category: 'forms', name: 'Form status' });
    expect(patterns).toContainEqual({ category: 'reactivity', name: 'Suspense' });
  });

  it('does not treat unrelated functions named use as React hooks or Suspense', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'components', 'UtilityWidget.tsx');
    const samples = [
      `
function use(value: string) {
  return value;
}

export function UtilityWidget() {
  return <div>{use("local value")}</div>;
}
`,
      `
import { use } from "other-library";

export function UtilityWidget() {
  const value = use("plain value");
  return <div>{value}</div>;
}
`
    ];

    for (const code of samples) {
      const result = await analyzer.analyze(filePath, code);
      const patterns = (result.metadata.detectedPatterns || []) as Array<{
        category: string;
        name: string;
      }>;

      expect(patterns).not.toContainEqual({ category: 'reactHooks', name: 'Built-in hooks' });
      expect(patterns).not.toContainEqual({ category: 'reactivity', name: 'Suspense' });
    }
  });

  it('recognizes aliased use imports from React', async () => {
    const analyzer = new ReactAnalyzer();
    const filePath = path.join(process.cwd(), 'src', 'components', 'AliasedUseWidget.tsx');
    const code = `
import { use as readPromise } from "react";

export function AliasedUseWidget({ value }: { value: Promise<string> }) {
  return <div>{readPromise(value)}</div>;
}
`;

    const result = await analyzer.analyze(filePath, code);
    const patterns = (result.metadata.detectedPatterns || []) as Array<{
      category: string;
      name: string;
    }>;

    expect(patterns).toContainEqual({ category: 'reactHooks', name: 'Built-in hooks' });
    expect(patterns).toContainEqual({ category: 'reactivity', name: 'Suspense' });
  });

  it('does not claim React framework when react dependency is absent', async () => {
    const analyzer = new ReactAnalyzer();
    const tempRoot = path.join(process.cwd(), 'tests', '.tmp', `react-${randomUUID()}`);
    await mkdir(tempRoot, { recursive: true });
    try {
      await writeFile(
        path.join(tempRoot, 'package.json'),
        JSON.stringify({ name: 'plain-node', dependencies: { lodash: '^4' } })
      );
      const metadata = await analyzer.detectCodebaseMetadata(tempRoot);
      expect(metadata.framework).toBeUndefined();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('populates framework.indicators when React is detected', async () => {
    const analyzer = new ReactAnalyzer();
    const tempRoot = path.join(process.cwd(), 'tests', '.tmp', `react-${randomUUID()}`);
    await mkdir(tempRoot, { recursive: true });
    try {
      await writeFile(
        path.join(tempRoot, 'package.json'),
        JSON.stringify({
          name: 'react-app',
          dependencies: { react: '^18', 'react-dom': '^18' },
          devDependencies: { '@types/react': '^18' }
        })
      );
      const metadata = await analyzer.detectCodebaseMetadata(tempRoot);
      expect(metadata.framework?.type).toBe('react');
      expect(metadata.framework?.indicators).toContain('dep:react');
      expect(metadata.framework?.indicators).toContain('dep:react-dom');
      expect(metadata.framework?.indicators).toContain('dep:@types/react');
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('detects plain JS React project with react + react-dom + src directory', async () => {
    const analyzer = new ReactAnalyzer();
    const tempRoot = path.join(process.cwd(), 'tests', '.tmp', `react-${randomUUID()}`);
    await mkdir(tempRoot, { recursive: true });
    await mkdir(path.join(tempRoot, 'src'), { recursive: true });
    try {
      await writeFile(
        path.join(tempRoot, 'package.json'),
        JSON.stringify({
          name: 'plain-react-app',
          dependencies: { react: '^18', 'react-dom': '^18' }
        })
      );
      const metadata = await analyzer.detectCodebaseMetadata(tempRoot);
      expect(metadata.framework?.type).toBe('react');
      expect(metadata.framework?.indicators).toContain('dep:react');
      expect(metadata.framework?.indicators).toContain('dep:react-dom');
      expect(metadata.framework?.indicators).toContain('disk:src-directory');
      expect(metadata.framework?.indicators?.length).toBeGreaterThanOrEqual(3);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
