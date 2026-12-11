import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { ReactAnalyzer as CurrentReactAnalyzer } from '../src/analyzers/react/index';
import { compareAnalyzers, loadMasterAnalyzer } from './analyzer-baseline.js';

const REACT_CONTEXT_DI = { category: 'dependencyInjection', name: 'React Context' };

let masterAnalyzer: CurrentReactAnalyzer | undefined;

if (compareAnalyzers) {
  beforeAll(async () => {
    const baseline = await loadMasterAnalyzer<{ ReactAnalyzer: typeof CurrentReactAnalyzer }>(
      'src/analyzers/react/index.ts'
    );
    masterAnalyzer = new baseline.ReactAnalyzer();
  });
}

class ReactAnalyzer extends CurrentReactAnalyzer {
  override canAnalyze(filePath: string, code?: string) {
    const result = super.canAnalyze(filePath, code);
    if (masterAnalyzer) expect.soft(result, code).toBe(masterAnalyzer.canAnalyze(filePath, code));
    return result;
  }

  override async detectCodebaseMetadata(rootPath: string) {
    const result = await super.detectCodebaseMetadata(rootPath);
    if (masterAnalyzer) {
      expect
        .soft(result.framework)
        .toEqual((await masterAnalyzer.detectCodebaseMetadata(rootPath)).framework);
    }
    return result;
  }

  override async analyze(
    filePath: string,
    code: string,
    improvement?: 'definite non-context' | 'confirmed direct context'
  ) {
    const result = await super.analyze(filePath, code);
    if (masterAnalyzer) {
      const categories = (analysis: typeof result) =>
        analysis.metadata.detectedPatterns
          ?.filter(({ name }) => name === 'React Context')
          .map(({ category }) => category) ?? [];
      const master = categories(await masterAnalyzer.analyze(filePath, code));
      const actual = categories(result);
      const contextCategories = ['stateManagement', 'dependencyInjection'];
      if (improvement === 'definite non-context') {
        expect.soft(master, code).toEqual(contextCategories);
        expect.soft(actual, code).toEqual([]);
      } else if (improvement === 'confirmed direct context') {
        // The pinned master does not detect this form despite the Round 5 review's expectation.
        expect.soft(master, code).toEqual([]);
        expect.soft(actual, code).toEqual(contextCategories);
      } else {
        expect.soft(actual, code).toEqual(master);
      }
    }
    return result;
  }
}

describe('ReactAnalyzer', () => {
  it('detects direct JSX for a relative default context with a Context name', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'react-context-'));
    try {
      const analyzer = new ReactAnalyzer();
      const filePath = path.join(dir, 'feature.tsx');
      const modulePath = path.join(dir, 'auth.ts');
      const code =
        "import AuthContext from './auth'; export const App = () => <AuthContext value={1} />;";
      const missing = await analyzer.analyze(filePath, code);
      expect(missing.metadata.detectedPatterns).not.toContainEqual(REACT_CONTEXT_DI);
      await writeFile(modulePath, 'export default { Provider: () => null };');
      const plain = await analyzer.analyze(filePath, code);
      expect(plain.metadata.detectedPatterns).not.toContainEqual(REACT_CONTEXT_DI);
      await writeFile(
        modulePath,
        "import { createContext } from 'react'; export default createContext(0);"
      );
      const { metadata } = await analyzer.analyze(filePath, code, 'confirmed direct context');
      expect(metadata.detectedPatterns).toContainEqual(REACT_CONTEXT_DI);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('uses local export evidence for relative default context imports', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'react-context-'));
    try {
      const analyzer = new ReactAnalyzer();
      const filePath = path.join(dir, 'feature.tsx');
      const contextPath = path.join(dir, 'AuthContext.ts');
      const code =
        "import Auth from './AuthContext'; export const App = () => <Auth.Provider value={1} />;";
      const cases = [
        ['missing module', null, false],
        ['plain object', 'export default { Provider: () => null };', false],
        [
          'typed plain object',
          'export default { Provider: (_props: { value: number }) => null };',
          false
        ],
        ['function', 'export default function Provider() { return null; }', false],
        ['class', 'export default class Provider {}', false],
        ['primitive', 'export default 1;', false],
        ['unparsable module', 'export default (', true],
        ['unknown default expression', 'export default getContext();', true],
        [
          'factory referenced elsewhere',
          "import { createContext as makeContext } from 'react'; export default { Provider: () => makeContext(0) };",
          true
        ],
        [
          'context factory',
          "import { createContext } from 'react'; export default createContext(0);",
          true
        ]
      ] as const;
      for (const [label, moduleCode, expected] of cases) {
        if (moduleCode) await writeFile(contextPath, moduleCode);
        const { metadata } = await analyzer.analyze(
          filePath,
          code,
          expected ? undefined : 'definite non-context'
        );
        expect
          .soft(
            metadata.detectedPatterns?.some(
              ({ category, name }) => category === 'dependencyInjection' && name === 'React Context'
            ),
            label
          )
          .toBe(expected);
        expect
          .soft(
            metadata.detectedPatterns?.some(
              ({ category, name }) => category === 'stateManagement' && name === 'React Context'
            ),
            label
          )
          .toBe(expected);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('compares the remaining judge inputs with master', async () => {
    const auth = "import { createContext } from 'react'; export default createContext(0);";
    const cases = [
      {
        code: "import AuthContext from './AuthContext'; export const App = () => <AuthContext.Provider value={1} />;",
        files: {},
        expected: true
      },
      {
        code: "import AuthContext from './AuthContext'; export const App = () => <AuthContext.Provider value={1} />;",
        files: { 'AuthContext.ts': 'export default { Provider: () => null };' },
        expected: false,
        improvement: 'definite non-context'
      },
      {
        code: "import Auth from './AuthContext'; export const App = () => <Auth.Provider value={1} />;",
        files: {
          'AuthContext.ts': 'const plain = { Provider: () => null }; export default plain;'
        },
        expected: true
      },
      {
        code: "import Auth from './auth'; export const App = () => <Auth value={1} />;",
        files: { 'auth.ts': auth },
        expected: false
      },
      {
        code: "import Auth from './state'; export const App = () => <Auth.Provider value={1} />;",
        files: { 'state.ts': "export { default } from './auth';", 'auth.ts': auth },
        expected: false
      },
      {
        code: "import { createContext as makeContext } from 'preact'; export default makeContext(0);",
        files: {},
        expected: false
      }
    ] as const;
    const analyzer = new ReactAnalyzer();
    for (const fixture of cases) {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'react-context-'));
      try {
        for (const [file, content] of Object.entries(fixture.files)) {
          await writeFile(path.join(dir, file), content);
        }
        const result = await analyzer.analyze(
          path.join(dir, 'feature.tsx'),
          fixture.code,
          'improvement' in fixture ? fixture.improvement : undefined
        );
        const patterns = result.metadata.detectedPatterns ?? [];
        (fixture.expected ? expect.soft(patterns) : expect.soft(patterns).not).toContainEqual(
          REACT_CONTEXT_DI
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  const contextModules = [
    ['default re-export', "export { default } from './auth';", 'export default createContext(0);'],
    [
      'import then export',
      "import Ctx from './auth'; export default Ctx;",
      'export default createContext(0);'
    ],
    [
      'named re-export as default',
      "export { AuthContext as default } from './auth';",
      'export const AuthContext = createContext(0);'
    ],
    ['package default re-export', "export { default } from '@pkg/auth-context';", null]
  ] as const;

  it.each(
    contextModules.flatMap(([label, moduleCode, authCode]) => [
      { label, moduleCode, authCode, binding: 'AuthContext', moduleName: 'state' },
      { label, moduleCode, authCode, binding: 'Auth', moduleName: 'AuthContext' }
    ])
  )(
    'detects $binding through $label in $moduleName',
    async ({ binding, moduleName, moduleCode, authCode }) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'react-context-'));
      try {
        await writeFile(path.join(dir, `${moduleName}.ts`), moduleCode);
        if (authCode) {
          await writeFile(
            path.join(dir, 'auth.ts'),
            `import { createContext } from 'react'; ${authCode}`
          );
        }
        const code = `import ${binding} from './${moduleName}'; export const App = () => <${binding}.Provider value={1} />;`;
        const { metadata } = await new ReactAnalyzer().analyze(path.join(dir, 'feature.tsx'), code);

        expect(metadata.detectedPatterns).toContainEqual(REACT_CONTEXT_DI);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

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
    ['context package basename', '@app/AuthContext', null, null, true],
    ['hyphenated package basename', '@app/auth-context', null, null, true],
    ['dotted package basename', '@app/auth.context', null, null, true],
    ['underscored package basename with extension', '@app/auth_context.tsx', null, null, true],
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
